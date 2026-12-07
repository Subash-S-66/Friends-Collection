import { useState, useEffect, useRef } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import {
  HiOutlineShoppingBag,
  HiOutlineLockClosed,
  HiOutlineCheckCircle,
  HiArrowRight,
  HiOutlineShieldCheck,
  HiOutlineClock,
  HiOutlineRefresh,
  HiOutlineExclamationCircle,
  HiOutlinePencilAlt,
  HiOutlineTrash,
  HiOutlinePlus
} from 'react-icons/hi';
import toast from 'react-hot-toast';
import API from '../utils/api';
import { getCachedSettings, setCachedSettings, parseShippingSettings } from '../utils/settings';
import { useCart } from '../context/CartContext';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { formatPrice, getImageUrl, handleImageError } from '../utils/formatters';
import AddressModal from '../components/AddressModal';

const Checkout = () => {
  const navigate = useNavigate();
  const { items, availableItems, outOfStockCount, subtotal, clearCart, getSavedAddress, saveAddress, refreshCartStock, removeItem } = useCart();
  const { user, updateUser } = useAuth();
  const { confirm } = useConfirm();
  const isOrderPlacedRef = useRef(false);

  // Address Modal state for Checkout
  const [addressModalOpen, setAddressModalOpen] = useState(false);
  const [selectedAddressForEdit, setSelectedAddressForEdit] = useState(null);

  // Idempotency key & optional risk-triggered COD verification OTP state
  const generateIdempotencyKey = () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `fc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const [idempotencyKey, setIdempotencyKey] = useState(generateIdempotencyKey);
  const [codOtpRequired, setCodOtpRequired] = useState(false);
  const [codOtp, setCodOtp] = useState('');
  const [codOtpSent, setCodOtpSent] = useState(false);
  const [codOtpSending, setCodOtpSending] = useState(false);

  const handleOpenAddAddress = () => {
    setSelectedAddressForEdit(null);
    setAddressModalOpen(true);
  };

  const handleOpenEditAddress = (e, addr) => {
    e.stopPropagation();
    setSelectedAddressForEdit(addr);
    setAddressModalOpen(true);
  };

  const handleDeleteAddress = async (e, addr) => {
    e.stopPropagation();
    const ok = await confirm({
      title: 'Delete Saved Address?',
      message: `Are you sure you want to delete this saved ${addr.label || 'Home'} address?`,
      type: 'danger',
      confirmText: 'Yes, Delete Address',
      cancelText: 'Keep Address',
      details: `${addr.street}, ${addr.city}, ${addr.state} - ${addr.pincode}`
    });
    if (!ok) return;

    try {
      const res = await API.delete(`/auth/address/${addr._id}`);
      if (user) {
        updateUser({ ...user, savedAddresses: res.data });
      }
      toast.success('Address removed from profile', { icon: '🗑️' });

      // If deleted address was currently selected, reset or select new default
      if (formData.street === addr.street && formData.pincode === addr.pincode) {
        const remaining = res.data || [];
        const nextDefault = remaining.find((a) => a.isDefault) || remaining[0];
        if (nextDefault) {
          handleSelectSavedAddress(nextDefault);
        } else {
          setFormData((prev) => ({
            ...prev,
            street: '',
            pincode: ''
          }));
        }
      }
    } catch (err) {
      console.error('Error deleting address at checkout:', err);
      toast.error(err.response?.data?.message || 'Could not delete address');
    }
  };

  const handleAddressSuccess = (updatedAddresses) => {
    if (user && updatedAddresses) {
      updateUser({ ...user, savedAddresses: updatedAddresses });
      const active = selectedAddressForEdit
        ? updatedAddresses.find((a) => a._id === selectedAddressForEdit._id)
        : updatedAddresses[updatedAddresses.length - 1];
      if (active) {
        handleSelectSavedAddress(active);
      }
    }
  };

  const initialSettings = parseShippingSettings(getCachedSettings());
  const [threshold, setThreshold] = useState(initialSettings.freeShippingThreshold);
  const [shippingFee, setShippingFee] = useState(initialSettings.shippingFee);
  const [gstPercentage, setGstPercentage] = useState(initialSettings.gstPercentage ?? 5);
  const [settingsLoaded, setSettingsLoaded] = useState(initialSettings.isLoaded);

  useEffect(() => {
    API.get('/settings').then(res => {
      if (res.data && typeof res.data === 'object') {
        setCachedSettings(res.data);
        const parsed = parseShippingSettings(res.data);
        if (parsed.freeShippingThreshold !== null) {
          setThreshold(parsed.freeShippingThreshold);
        }
        if (parsed.shippingFee !== null) {
          setShippingFee(parsed.shippingFee);
        }
        if (parsed.gstPercentage !== null) {
          setGstPercentage(parsed.gstPercentage);
        }
        setSettingsLoaded(true);
      }
    }).catch(() => {});
  }, []);

  const freeShippingThreshold = threshold;
  const isFreeShipping = settingsLoaded && freeShippingThreshold !== null ? subtotal >= freeShippingThreshold : false;
  const shippingCharge = subtotal === 0 ? 0 : (isFreeShipping ? 0 : (shippingFee ?? 0));
  const grandTotal = subtotal + shippingCharge;

  // Compute item-level custom GST or fallback to store global GST
  let calculatedTaxable = 0;
  let calculatedGst = 0;
  let hasCustomGstItem = false;
  (availableItems || []).forEach((item) => {
    const itemTotal = (item.price || 0) * (item.quantity || 1);
    const itemRate = (item.product?.gstRate !== null && item.product?.gstRate !== undefined)
      ? Number(item.product.gstRate)
      : (item.gstRate !== null && item.gstRate !== undefined ? Number(item.gstRate) : gstPercentage);
    if ((item.product?.gstRate !== null && item.product?.gstRate !== undefined && Number(item.product.gstRate) !== gstPercentage) ||
        (item.gstRate !== null && item.gstRate !== undefined && Number(item.gstRate) !== gstPercentage)) {
      hasCustomGstItem = true;
    }
    const itemTaxable = itemRate > 0 ? (itemTotal / (1 + itemRate / 100)) : itemTotal;
    const itemTax = itemRate > 0 ? (itemTotal - itemTaxable) : 0;
    calculatedTaxable += itemTaxable;
    calculatedGst += itemTax;
  });

  const taxableSubtotal = Math.round(calculatedTaxable * 100) / 100;
  const estimatedGst = Math.round(calculatedGst * 100) / 100;
  const effectiveGstDisplayRate = (subtotal - estimatedGst) > 0
    ? Math.round((estimatedGst / (subtotal - estimatedGst)) * 10000) / 100
    : gstPercentage;

  // Razorpay Gateway Config
  const [razorpayConfig, setRazorpayConfig] = useState({ keyId: '', isConfigured: false });
  useEffect(() => {
    API.get('/payment/razorpay-key')
      .then((res) => {
        if (res.data) setRazorpayConfig(res.data);
      })
      .catch((err) => console.warn('Could not load Razorpay key from backend:', err));
  }, []);

  const handleSendCodOtp = async () => {
    const cleanPhone = (formData.phone || '').replace(/\D/g, '');
    const cleanEmail = (formData.email || '').trim();
    if (!/^[6-9]\d{9}$/.test(cleanPhone) || !cleanEmail) {
      toast.error('Please enter valid phone and email first.');
      return;
    }
    setCodOtpSending(true);
    try {
      const res = await API.post('/orders/cod-otp', {
        phone: cleanPhone,
        email: cleanEmail,
        name: formData.name.trim()
      });
      setCodOtpSent(true);
      toast.success(res.data?.message || 'Verification code sent to your email.');
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not send COD verification code.');
    } finally {
      setCodOtpSending(false);
    }
  };

  const loadRazorpayScript = () => {
    return new Promise((resolve) => {
      if (typeof window !== 'undefined' && window.Razorpay) {
        resolve(true);
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.async = true;
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.body.appendChild(script);
    });
  };

  // 10-Minute Stock Reservation Session
  const [sessionId] = useState(() => {
    let sid = sessionStorage.getItem('fc_checkout_session');
    if (!sid) {
      sid = 'chk_' + Math.random().toString(36).substring(2, 9) + Date.now().toString(36);
      sessionStorage.setItem('fc_checkout_session', sid);
    }
    return sid;
  });

  // Automatically verify live database stock on checkout mount
  useEffect(() => {
    refreshCartStock();
  }, [refreshCartStock]);

  const [formData, setFormData] = useState({
    name: '',
    phone: '',
    secondaryPhone: '',
    email: '',
    gstNumber: '',
    street: '',
    city: '',
    state: '',
    pincode: '',
    saveInfo: true,
    paymentMethod: 'razorpay', // 'razorpay' | 'cod'
  });

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [outOfStockRefundNotice, setOutOfStockRefundNotice] = useState(null);

  // Amazon / Flipkart style Cash on Delivery validation:
  // If ANY item in available cart has acceptCashOnDelivery === false, disable COD
  const codDisabledItems = availableItems.filter((item) => item.acceptCashOnDelivery === false);
  const isCodDisabled = codDisabledItems.length > 0;

  // Automatically reset payment method away from COD if cart contains non-COD products
  useEffect(() => {
    if (isCodDisabled && formData.paymentMethod === 'cod') {
      setFormData((prev) => ({ ...prev, paymentMethod: 'razorpay' }));
    }
  }, [isCodDisabled, formData.paymentMethod]);

  // Handler to remove a specific item directly from checkout to re-enable COD
  const handleRemoveFromCheckout = async (itemToRemove) => {
    const ok = await confirm({
      title: 'Remove Item from Bag?',
      message: `Are you sure you want to remove "${itemToRemove.title}" from your shopping bag?`,
      type: 'danger',
      confirmText: 'Yes, Remove',
      cancelText: 'Keep Item',
      details: (itemToRemove.size && itemToRemove.size.toLowerCase() !== 'no size') ? `Size: ${itemToRemove.size}${itemToRemove.color ? ` • ${itemToRemove.color}` : ''}` : (itemToRemove.color ? `Color: ${itemToRemove.color}` : null)
    });
    if (!ok) return;

    const norm = (s) => (s || '').toString().trim().toLowerCase();
    const idx = items.findIndex((it) => {
      const prodA = String(it.product?._id || it.product || '');
      const prodB = String(itemToRemove.product?._id || itemToRemove.product || '');
      return prodA === prodB && norm(it.size) === norm(itemToRemove.size) && norm(it.color) === norm(itemToRemove.color);
    });

    if (idx !== -1) {
      removeItem(idx);
      toast.success(`Removed "${itemToRemove.title}"`);
    }
  };

  const hasPrefilledRef = useRef(false);

  // Pre-fill form from user account or saved guest address (without clobbering active typing)
  useEffect(() => {
    // If order has already been placed, sold-out refund notice is shown, or submission is active, NEVER redirect to /cart!
    if (isOrderPlacedRef.current || outOfStockRefundNotice || submitting) return;

    if (availableItems.length === 0) {
      navigate('/cart');
      return;
    }

    if (hasPrefilledRef.current) return;
    hasPrefilledRef.current = true;

    const saved = getSavedAddress();
    if (user) {
      const defaultAddr =
        user.savedAddresses?.find((a) => a.isDefault) ||
        user.savedAddresses?.[0] ||
        {};

      setFormData((prev) => ({
        ...prev,
        name: user.name || prev.name,
        phone: user.phone || defaultAddr.phone || prev.phone,
        secondaryPhone: user.secondaryPhone || defaultAddr.secondaryPhone || prev.secondaryPhone,
        email: user.email || prev.email,
        gstNumber: user.gstNumber || defaultAddr.gstNumber || saved?.gstNumber || prev.gstNumber || '',
        street: defaultAddr.street || saved?.street || prev.street,
        city: defaultAddr.city || saved?.city || prev.city,
        state: defaultAddr.state || saved?.state || prev.state,
        pincode: defaultAddr.pincode || saved?.pincode || prev.pincode,
      }));
    } else if (saved) {
      setFormData((prev) => ({
        ...prev,
        name: saved.name || '',
        phone: saved.phone || '',
        secondaryPhone: saved.secondaryPhone || '',
        email: saved.email || '',
        gstNumber: saved.gstNumber || '',
        street: saved.street || '',
        city: saved.city || '',
        state: saved.state || '',
        pincode: saved.pincode || '',
      }));
    }
  }, [user, availableItems.length, navigate, submitting, outOfStockRefundNotice]);

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    setFormData((prev) => ({
      ...prev,
      [name]: type === 'checkbox' ? checked : value,
    }));
    setErrorMsg('');
  };

  const handleSelectSavedAddress = (addr) => {
    setFormData((prev) => ({
      ...prev,
      street: addr.street,
      city: addr.city || prev.city,
      state: addr.state || prev.state,
      pincode: addr.pincode || prev.pincode,
      phone: addr.phone || user?.phone || prev.phone,
      secondaryPhone: addr.secondaryPhone || user?.secondaryPhone || prev.secondaryPhone,
      gstNumber: addr.gstNumber || user?.gstNumber || prev.gstNumber || '',
    }));
    toast.success(`Loaded "${addr.label || 'Saved Address'}"! You can edit any details below.`, { icon: '📍' });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return; // Prevent double entry clicks
    setErrorMsg('');

    // Prevent submission with COD if any item is not COD-eligible
    if (formData.paymentMethod === 'cod' && isCodDisabled) {
      const msg = 'Cash on Delivery is unavailable because some items in your cart do not accept COD. Please choose Online Payment or remove those items.';
      setErrorMsg(msg);
      toast.error(msg);
      return;
    }

    // Validation for primary phone (strictly 10-digit Indian mobile)
    const cleanPhone = formData.phone.replace(/\D/g, '');
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      const msg = 'Please enter a valid 10-digit Indian mobile number for primary contact.';
      setErrorMsg(msg);
      toast.error(msg);
      return;
    }

    // Validation for mandatory email address (strictly required for tax invoice & order tracking)
    const cleanEmail = (formData.email || '').trim().toLowerCase();
    const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
    if (!cleanEmail || !emailRegex.test(cleanEmail)) {
      const msg = 'Please enter a valid email address to receive your order confirmation & tax invoice.';
      setErrorMsg(msg);
      toast.error(msg);
      return;
    }

    // Validation for 2nd phone number (optional)
    let cleanSecPhone = '';
    if (formData.secondaryPhone && formData.secondaryPhone.trim()) {
      cleanSecPhone = formData.secondaryPhone.replace(/\D/g, '');
      if (!/^[6-9]\d{9}$/.test(cleanSecPhone)) {
        const msg = 'Please enter a valid 10-digit Indian mobile number for the 2nd number (or leave it blank).';
        setErrorMsg(msg);
        toast.error(msg);
        return;
      }
      if (cleanSecPhone === cleanPhone) {
        const msg = 'Alternate 2nd number should be different from your primary mobile number.';
        setErrorMsg(msg);
        toast.error(msg);
        return;
      }
    }

    if (!formData.street.trim()) {
      const msg = 'Please enter your house/flat number and street address.';
      setErrorMsg(msg);
      toast.error(msg);
      return;
    }

    if (!/^\d{6}$/.test(formData.pincode.trim())) {
      const msg = 'Please enter a valid 6-digit postal pincode.';
      setErrorMsg(msg);
      toast.error(msg);
      return;
    }

    setSubmitting(true);

    try {
      const cleanGst = (formData.gstNumber || '').toString().trim().toUpperCase();

      // Save address locally if opted
      if (formData.saveInfo) {
        saveAddress({
          name: formData.name.trim(),
          phone: cleanPhone,
          secondaryPhone: cleanSecPhone,
          email: cleanEmail,
          gstNumber: cleanGst,
          street: formData.street.trim(),
          city: formData.city.trim(),
          state: formData.state.trim(),
          pincode: formData.pincode.trim(),
        });

        // Also save/update address directly in User profile in MongoDB if logged in
        if (user) {
          try {
            const profileRes = await API.put('/auth/profile', {
              name: formData.name.trim(),
              phone: cleanPhone,
              secondaryPhone: cleanSecPhone,
              gstNumber: cleanGst,
              address: {
                street: formData.street.trim(),
                city: formData.city.trim(),
                state: formData.state.trim(),
                pincode: formData.pincode.trim(),
                gstNumber: cleanGst,
                label: 'Home'
              }
            });
            if (profileRes.data && updateUser) {
              updateUser(profileRes.data);
            }
          } catch (profileErr) {
            console.warn('Could not sync address to profile:', profileErr);
          }
        }
      }

      const orderPayload = {
        sessionId,
        idempotencyKey,
        ...(codOtp ? { codOtp: codOtp.trim() } : {}),
        items: availableItems.map((item) => ({
          product: item.product,
          quantity: item.quantity,
          size: item.size || '',
          color: item.color || '',
          title: item.title,
        })),
        customer: {
          name: formData.name.trim(),
          phone: cleanPhone,
          secondaryPhone: cleanSecPhone,
          email: cleanEmail,
          gstNumber: cleanGst,
          address: {
            street: formData.street.trim(),
            city: formData.city.trim(),
            state: formData.state.trim(),
            pincode: formData.pincode.trim(),
          },
        },
        shippingCharge,
        saveAddress: formData.saveInfo
      };

      // 1. ONLINE PAYMENT VIA RAZORPAY
      if (formData.paymentMethod === 'razorpay') {
        const keyToUse = razorpayConfig.keyId || import.meta.env.VITE_RAZORPAY_KEY_ID;

        // If keys are not configured yet, advise the user
        if (!keyToUse && !razorpayConfig.isConfigured) {
          setSubmitting(false);
          const notice = 'Razorpay keys are not yet configured in server .env. Please fill RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET, or choose Cash on Delivery to complete your purchase.';
          setErrorMsg(notice);
          toast.error(notice, { duration: 6000 });
          return;
        }

        // Ensure Razorpay SDK script is ready
        const isLoaded = await loadRazorpayScript();
        if (!isLoaded || typeof window.Razorpay === 'undefined') {
          setSubmitting(false);
          const err = 'Failed to load Razorpay payment gateway. Please check your internet connection or choose Cash on Delivery.';
          setErrorMsg(err);
          toast.error(err);
          return;
        }

        // Create secure Payment Draft and Razorpay Order on server (No order placed in MongoDB yet!)
        let rzpOrderData;
        try {
          const createRes = await API.post('/payment/create-order', {
            items: availableItems.map((item) => ({
              product: item.product,
              quantity: item.quantity,
              size: item.size || '',
              color: item.color || '',
              title: item.title,
            })),
            customer: {
              name: formData.name.trim(),
              phone: cleanPhone,
              secondaryPhone: cleanSecPhone,
              email: cleanEmail,
              gstNumber: cleanGst,
              address: {
                street: formData.street.trim(),
                city: formData.city.trim(),
                state: formData.state.trim(),
                pincode: formData.pincode.trim(),
              },
            },
            sessionId,
            idempotencyKey,
            saveAddress: formData.saveInfo
          });
          rzpOrderData = createRes.data;
        } catch (createErr) {
          setSubmitting(false);
          const errMsg = createErr.response?.data?.message || 'Could not initiate Razorpay payment.';
          setErrorMsg(errMsg);
          toast.error(errMsg, { duration: 6000 });
          return;
        }

        // Configure Razorpay checkout options
        const rzpOptions = {
          key: rzpOrderData.keyId || keyToUse,
          amount: rzpOrderData.amount,
          currency: rzpOrderData.currency || 'INR',
          name: 'Friends Collections',
          description: 'Online Payment (Cards, UPI, NetBanking)',
          image: '/logo.png',
          order_id: rzpOrderData.razorpayOrderId,
          prefill: {
            name: formData.name.trim(),
            email: cleanEmail,
            contact: cleanPhone
          },
          notes: {
            customerPhone: cleanPhone
          },
          theme: {
            color: '#54142D'
          },
          handler: async function (response) {
            // Cryptographically verify HMAC-SHA256 signature on backend and place confirmed order
            try {
              setSubmitting(true);
              toast.loading('Verifying secure payment with Razorpay...', { id: 'rzp-verify' });

              const verifyRes = await API.post(
                '/payment/verify',
                {
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_signature: response.razorpay_signature
                },
                { timeout: 30000 }
              );

              if (verifyRes.data?.success && verifyRes.data?.order) {
                // Mark order placed immediately to prevent any empty-cart redirection
                isOrderPlacedRef.current = true;
                toast.success('🎉 Payment verified! Order placed successfully.', { id: 'rzp-verify' });

                // SUCCESS ONLY: Clear hold session and clear cart!
                sessionStorage.removeItem('fc_checkout_session');
                clearCart();

                navigate(`/order-success/${verifyRes.data.order.orderId}`, {
                  replace: true,
                  state: { order: verifyRes.data.order }
                });
              } else {
                setIdempotencyKey(generateIdempotencyKey());
                toast.error('Payment verification failed. Please contact support.', { id: 'rzp-verify' });
              }
            } catch (vErr) {
              console.error('Verification error:', vErr);
              setIdempotencyKey(generateIdempotencyKey());
              const errData = vErr.response?.data || {};
              const vMsg = errData.message || 'Payment verification failed. Your items remain in your cart.';
              if (errData.isOutOfStock) {
                isOrderPlacedRef.current = true;
                setOutOfStockRefundNotice({
                  message: vMsg,
                  autoRefunded: Boolean(errData.autoRefunded),
                  refundId: errData.refundId || '',
                  paymentId: errData.paymentId || response?.razorpay_payment_id || '',
                  razorpayOrderId: errData.razorpayOrderId || response?.razorpay_order_id || rzpOrderData.razorpayOrderId || '',
                  amountInr: errData.amountInr ?? grandTotal,
                  refundDays: errData.refundDays || '5–7 business days',
                  itemTitle: errData.failedItem?.title || '',
                  email: cleanEmail
                });
                toast.dismiss('rzp-verify');
                refreshCartStock();
              } else {
                toast.error(vMsg, { id: 'rzp-verify', duration: 8000 });
              }
            } finally {
              setSubmitting(false);
            }
          },
          modal: {
            ondismiss: function () {
              setSubmitting(false);
              setIdempotencyKey(generateIdempotencyKey());
              API.post('/payment/failure', {
                razorpayOrderId: rzpOrderData.razorpayOrderId,
                sessionId,
                errorReason: 'Payment cancelled or dismissed by customer'
              }).catch(() => {});
              toast('Payment was not completed. No order was placed, and your items remain safely in your cart.', {
                icon: 'ℹ️',
                duration: 5000
              });
              // CRITICAL: DO NOT CLEAR CART!
            }
          }
        };

        try {
          const rzp = new window.Razorpay(rzpOptions);
          rzp.on('payment.failed', function (resp) {
            setSubmitting(false);
            setIdempotencyKey(generateIdempotencyKey());
            API.post('/payment/failure', {
              razorpayOrderId: rzpOrderData.razorpayOrderId,
              sessionId,
              errorReason: resp.error?.description || 'Transaction failed'
            }).catch(() => {});
            toast.error(`Payment Failed: ${resp.error?.description || 'Payment was unsuccessful'}. No order was placed, and your cart items are saved.`, {
              duration: 6000
            });
            // CRITICAL: DO NOT CLEAR CART!
          });

          rzp.open();
          return;
        } catch (rzpOpenErr) {
          setSubmitting(false);
          setIdempotencyKey(generateIdempotencyKey());
          console.error('Failed to open Razorpay gateway:', rzpOpenErr);
          toast.error('Could not initialize payment gateway. Please choose Cash on Delivery or refresh.');
          return;
        }
      }

      // 2. CASH ON DELIVERY (COD)
      const res = await API.post('/orders', {
        ...orderPayload,
        paymentMethod: 'cod',
        paymentStatus: 'payment_pending'
      });
      const placedOrder = res.data;

      // Mark order placed before clearing cart so empty-cart hook doesn't redirect to /cart
      isOrderPlacedRef.current = true;
      sessionStorage.removeItem('fc_checkout_session');
      clearCart();
      toast.success('🎉 Order placed successfully with Cash on Delivery!');

      // Redirect to confirmation page
      navigate(`/order-success/${placedOrder.orderId}`, {
        replace: true,
        state: { order: placedOrder }
      });
    } catch (err) {
      setSubmitting(false);
      console.error('Checkout error:', err);
      const data = err.response?.data || {};
      if (data.requiresCodOtp) {
        setCodOtpRequired(true);
        setIdempotencyKey(generateIdempotencyKey());
      }
      const msg =
        data.message ||
        (err.response?.status === 429
          ? 'Too many order attempts. Please wait a few minutes before trying again.'
          : 'Failed to place order. Please check your details and try again.');
      setErrorMsg(msg);
      toast.error(msg);
      if (data.isOutOfStock || msg.toLowerCase().includes('out of stock')) {
        setIdempotencyKey(generateIdempotencyKey());
        refreshCartStock();
      }
    } finally {
      if (formData.paymentMethod !== 'razorpay') {
        setSubmitting(false);
      }
    }
  };

  const cleanPhoneInput = (formData.phone || '').toString().replace(/\D/g, '');
  const isPhoneValid = /^[6-9]\d{9}$/.test(cleanPhoneInput);
  const isEmailValid = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test((formData.email || '').toString().trim());

  if (outOfStockRefundNotice) {
    const waSupportText = encodeURIComponent(
      `Hi Friends Collections Support, my dress sold out during payment.\nOrder Ref: ${outOfStockRefundNotice.razorpayOrderId}\nTransaction ID: ${outOfStockRefundNotice.paymentId}\nRefund ID: ${outOfStockRefundNotice.refundId || 'Pending'}`
    );
    return (
      <div className="min-h-screen bg-cream py-10 sm:py-16 px-4">
        <div className="max-w-xl mx-auto bg-white rounded-3xl p-6 sm:p-10 shadow-xl border border-amber-200/90 space-y-6 animate-fade-in">
          <div className="text-center space-y-3">
            <div className={`w-16 h-16 mx-auto rounded-2xl flex items-center justify-center ${
              outOfStockRefundNotice.autoRefunded ? 'bg-amber-100 text-amber-700' : 'bg-red-100 text-red-700'
            }`}>
              <HiOutlineExclamationCircle className="w-9 h-9" />
            </div>
            <span className={`inline-block text-[11px] font-bold uppercase tracking-widest px-3 py-1 rounded-full border ${
              outOfStockRefundNotice.autoRefunded
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-amber-50 text-amber-800 border-amber-200'
            }`}>
              {outOfStockRefundNotice.autoRefunded ? 'Automatic Refund Initiated' : 'Item Sold Out During Payment'}
            </span>
            <h1 className="font-serif text-2xl sm:text-3xl font-bold text-neutral-900">
              This Item Just Sold Out
            </h1>
            <p className="text-sm text-neutral-600 leading-relaxed">
              Sorry, {outOfStockRefundNotice.itemTitle ? <strong>"{outOfStockRefundNotice.itemTitle}"</strong> : 'the last available piece'} was purchased by another shopper moments before your order could be confirmed. Your order was not created.
            </p>
          </div>

          <div className={`p-4 rounded-2xl border text-xs sm:text-sm leading-relaxed ${
            outOfStockRefundNotice.autoRefunded
              ? 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
              : 'bg-amber-50/80 border-amber-200 text-amber-950'
          }`}>
            {outOfStockRefundNotice.autoRefunded ? (
              <p>
                <strong>Full Refund Initiated:</strong>{' '}
                <strong className="font-numeric">{formatPrice(outOfStockRefundNotice.amountInr)}</strong> has been automatically refunded to your original payment method and will typically be credited within <strong>{outOfStockRefundNotice.refundDays}</strong>.
              </p>
            ) : (
              <p>
                <strong>Refund Assistance:</strong> If money was debited from your account, please contact our support team on WhatsApp or email with your Transaction ID below for an immediate full refund (<strong>{outOfStockRefundNotice.refundDays}</strong>).
              </p>
            )}
          </div>

          <div className="bg-neutral-50 border border-neutral-200 rounded-2xl p-4 sm:p-5 space-y-2.5 text-xs sm:text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Refund Amount</span>
              <span className="font-numeric font-bold text-primary">{formatPrice(outOfStockRefundNotice.amountInr)}</span>
            </div>
            {outOfStockRefundNotice.refundId && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-neutral-500">Refund ID</span>
                <span className="font-mono font-bold text-emerald-700 break-all text-right">{outOfStockRefundNotice.refundId}</span>
              </div>
            )}
            {outOfStockRefundNotice.paymentId && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-neutral-500">Transaction / Payment ID</span>
                <span className="font-mono font-semibold text-neutral-900 break-all text-right">{outOfStockRefundNotice.paymentId}</span>
              </div>
            )}
            {outOfStockRefundNotice.razorpayOrderId && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-neutral-500">Order Reference</span>
                <span className="font-mono text-neutral-700 break-all text-right">{outOfStockRefundNotice.razorpayOrderId}</span>
              </div>
            )}
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Refund Timeline</span>
              <span className="font-semibold text-neutral-900">{outOfStockRefundNotice.refundDays}</span>
            </div>
          </div>

          {outOfStockRefundNotice.email && (
            <p className="text-center text-xs text-neutral-600">
              A confirmation email with your Refund ID and Transaction ID has been sent to <strong>{outOfStockRefundNotice.email}</strong>.
            </p>
          )}

          <div className="flex flex-col sm:flex-row flex-wrap gap-3 pt-2">
            {user && (
              <Link
                to="/account"
                className="flex-1 min-w-[140px] py-3 px-4 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs sm:text-sm text-center transition-colors"
              >
                View Refund in My Orders
              </Link>
            )}
            <Link
              to="/shop"
              className="flex-1 min-w-[140px] py-3 px-4 rounded-xl bg-primary hover:bg-primary-light text-white font-bold text-xs sm:text-sm text-center transition-colors"
            >
              Browse Similar Dresses
            </Link>
            <Link
              to="/cart"
              className="flex-1 min-w-[120px] py-3 px-4 rounded-xl bg-white hover:bg-neutral-50 text-neutral-800 border border-neutral-300 font-semibold text-xs sm:text-sm text-center transition-colors"
            >
              Back to Bag
            </Link>
            <a
              href={`https://wa.me/919500757024?text=${waSupportText}`}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-1 min-w-[140px] py-3 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs sm:text-sm text-center transition-colors"
            >
              WhatsApp Support
            </a>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-cream py-6 sm:py-12 overflow-x-hidden">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="mb-6">
          <nav className="text-xs text-neutral-500 mb-2 flex items-center gap-1.5">
            <Link to="/cart" className="hover:text-primary">Shopping Bag</Link>
            <span>/</span>
            <span className="text-primary font-semibold">Express Checkout</span>
          </nav>
          <h1 className="font-serif text-3xl font-bold text-neutral-900">Checkout</h1>
          <p className="text-xs text-neutral-500 mt-1">
            Complete your order in seconds. No account password required.
          </p>
        </div>


        {/* Out of Stock Notice if items are unavailable */}
        {outOfStockCount > 0 && (
          <div className="mb-8 p-4 sm:p-5 rounded-3xl bg-amber-50 border border-amber-300 shadow-sm flex items-start gap-3.5 text-amber-900 animate-fade-in">
            <HiOutlineExclamationCircle className="w-6 h-6 shrink-0 mt-0.5 text-amber-600" />
            <div className="flex-1">
              <h4 className="font-bold text-sm">Unavailable Items Excluded</h4>
              <p className="text-xs text-amber-800 leading-relaxed mt-0.5">
                {outOfStockCount} {outOfStockCount === 1 ? 'item in your bag is' : 'items in your bag are'} currently out of stock and excluded from checkout. Only available in-stock items will be ordered.
              </p>
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start">
          {/* Left Column: Delivery & Customer Info */}
          <div className="lg:col-span-7 min-w-0 space-y-6">
            {errorMsg && (
              <div className="p-4 rounded-2xl bg-red-50 border border-red-200 text-red-700 text-sm font-medium animate-shake break-words">
                {errorMsg}
              </div>
            )}

            {codOtpRequired && formData.paymentMethod === 'cod' && (
              <div className="p-4 sm:p-5 rounded-3xl bg-amber-50 border-2 border-amber-300 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h3 className="font-bold text-sm text-amber-950">Quick COD Order Verification Required</h3>
                    <p className="text-xs text-amber-800 mt-0.5">
                      For extra security on this Cash on Delivery order, send a 6-digit confirmation code to your email and enter it below.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={codOtpSending}
                    onClick={handleSendCodOtp}
                    className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {codOtpSending ? 'Sending...' : codOtpSent ? 'Resend Code' : 'Send Code'}
                  </button>
                </div>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={codOtp}
                    onChange={(e) => setCodOtp(e.target.value.replace(/\D/g, ''))}
                    placeholder="Enter 6-digit confirmation code"
                    className="flex-1 px-4 py-2.5 rounded-xl border border-amber-300 bg-white font-mono text-sm font-bold tracking-widest focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                  <span className="text-[11px] text-amber-800 font-medium">
                    Then tap &ldquo;Place Cash on Delivery Order&rdquo; again.
                  </span>
                </div>
              </div>
            )}

            {/* Contact Details Card */}
            <div className="bg-white rounded-3xl p-4 sm:p-8 border border-accent-100 shadow-sm space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap pb-3 border-b border-neutral-100">
                <h2 className="font-serif text-lg font-bold text-neutral-900">1. Contact Information</h2>
                {!user && (
                  <span className="text-xs text-neutral-500">
                    Already have an account?{' '}
                    <Link to="/login" className="text-primary font-semibold hover:underline">
                      Sign in
                    </Link>
                  </span>
                )}
              </div>

              {/* Logged-In User Banner */}
              {user && (
                <div className="p-3 sm:p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-3 text-xs text-emerald-900 overflow-hidden">
                  <div className="flex items-start sm:items-center gap-2 min-w-0 flex-1">
                    <HiOutlineCheckCircle className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5 sm:mt-0" />
                    <span className="min-w-0 break-words leading-relaxed">
                      Signed in as <strong className="break-words">{user.name}</strong> (<span className="break-all">{user.email}</span>). Details auto-filled from your profile — you can edit anything below.
                    </span>
                  </div>
                  <span className="self-start sm:self-auto text-[10px] font-bold uppercase tracking-wider bg-emerald-200/60 text-emerald-800 px-2.5 py-0.5 rounded-full shrink-0 whitespace-nowrap">
                    Auto-Filled
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="min-w-0">
                  <label className="block text-xs font-bold text-neutral-700 mb-1">
                    Full Name <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    name="name"
                    required
                    value={formData.name}
                    onChange={handleChange}
                    placeholder="Enter your full name"
                    className="w-full px-4 py-3 rounded-xl border border-accent-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent bg-neutral-50/50"
                  />
                </div>

                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-2 flex-wrap mb-1">
                    <label className="block text-xs font-bold text-neutral-700">
                      Mobile Number (Mandatory) <span className="text-red-500">*</span>
                    </label>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full transition-colors shrink-0 ${
                      isPhoneValid
                        ? 'bg-emerald-100 text-emerald-800'
                        : formData.phone.length > 0
                        ? 'bg-red-100 text-red-800'
                        : 'bg-primary/10 text-primary'
                    }`}>
                      {isPhoneValid ? '✓ 10 Digits Valid' : 'Primary Contact'}
                    </span>
                  </div>
                  <div className="relative">
                    <span className="absolute left-3.5 top-3.5 text-xs font-bold text-neutral-500">+91</span>
                    <input
                      type="tel"
                      name="phone"
                      required
                      maxLength={10}
                      value={formData.phone}
                      onChange={handleChange}
                      placeholder="10-digit mobile number"
                      className={`w-full pl-12 pr-4 py-3 rounded-xl border text-sm focus:outline-none focus:ring-2 transition-all bg-neutral-50/50 ${
                        formData.phone.length > 0 && !isPhoneValid
                          ? 'border-red-400 focus:ring-red-400 focus:border-red-400 bg-red-50/20'
                          : isPhoneValid
                          ? 'border-emerald-400 focus:ring-emerald-400 focus:border-emerald-400 bg-emerald-50/10'
                          : 'border-accent-200 focus:ring-primary focus:border-transparent'
                      }`}
                    />
                  </div>
                  {formData.phone.length > 0 && !isPhoneValid ? (
                    <p className="text-[11px] text-red-600 font-medium mt-1">
                      Must be a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9 ({cleanPhoneInput.length}/10 digits).
                    </p>
                  ) : (
                    <p className="text-[11px] text-neutral-400 mt-1">
                      Required for order dispatch SMS alerts and delivery verification.
                    </p>
                  )}
                </div>

                {/* Option for 2nd Number */}
                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-2 flex-wrap mb-1">
                    <label className="block text-xs font-bold text-neutral-700">
                      Alternate / 2nd Mobile Number (Optional)
                    </label>
                    <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200 shrink-0">
                      Backup Contact
                    </span>
                  </div>
                  <div className="relative">
                    <span className="absolute left-3.5 top-3.5 text-xs font-bold text-neutral-500">+91</span>
                    <input
                      type="tel"
                      name="secondaryPhone"
                      maxLength={10}
                      value={formData.secondaryPhone}
                      onChange={handleChange}
                      placeholder="Alternate mobile number (Optional)"
                      className="w-full pl-12 pr-4 py-3 rounded-xl border border-accent-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent bg-neutral-50/50"
                    />
                  </div>
                  <p className="text-[11px] text-neutral-400 mt-1">
                    Courier will call this 2nd number if primary number is unreachable.
                  </p>
                </div>

                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-2 flex-wrap mb-1">
                    <label className="block text-xs font-bold text-neutral-700">
                      Email Address (Mandatory) <span className="text-red-500">*</span>
                    </label>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full transition-colors shrink-0 ${
                      isEmailValid
                        ? 'bg-emerald-100 text-emerald-800'
                        : formData.email.length > 0
                        ? 'bg-red-100 text-red-800'
                        : 'bg-primary/10 text-primary'
                    }`}>
                      {isEmailValid ? '✓ Verified Format' : 'Receipt & Tax Invoice'}
                    </span>
                  </div>
                  <input
                    type="email"
                    name="email"
                    required
                    value={formData.email}
                    onChange={handleChange}
                    placeholder="name@example.com"
                    className={`w-full px-4 py-3 rounded-xl border text-sm focus:outline-none focus:ring-2 transition-all bg-neutral-50/50 ${
                      formData.email.length > 0 && !isEmailValid
                        ? 'border-red-400 focus:ring-red-400 focus:border-red-400 bg-red-50/20'
                        : isEmailValid
                        ? 'border-emerald-400 focus:ring-emerald-400 focus:border-emerald-400 bg-emerald-50/10'
                        : 'border-accent-200 focus:ring-primary focus:border-transparent'
                    }`}
                  />
                  {formData.email.length > 0 && !isEmailValid ? (
                    <p className="text-[11px] text-red-600 font-medium mt-1">
                      Please enter a valid email format (e.g. name@domain.com) to receive your invoice.
                    </p>
                  ) : (
                    <p className="text-[11px] text-neutral-400 mt-1">
                      Your official order confirmation & PDF tax invoice will be delivered here.
                    </p>
                  )}
                </div>

                {/* Optional Customer GSTIN Box */}
                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-2 flex-wrap mb-1">
                    <label className="block text-xs font-bold text-neutral-700">
                      GST Number / Business GSTIN (Optional)
                    </label>
                    <span className="text-[10px] font-semibold text-accent-800 bg-accent-50 px-2 py-0.5 rounded-full border border-accent-200 shrink-0">
                      B2B Tax Credit
                    </span>
                  </div>
                  <input
                    type="text"
                    name="gstNumber"
                    maxLength={15}
                    value={formData.gstNumber}
                    onChange={(e) => {
                      const val = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
                      setFormData((prev) => ({ ...prev, gstNumber: val }));
                      setErrorMsg('');
                    }}
                    placeholder="e.g. 33AAAAA0000A1Z5 (Optional)"
                    className="w-full px-4 py-3 rounded-xl border border-accent-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent bg-neutral-50/50 font-mono uppercase"
                  />
                  <p className="text-[11px] text-neutral-400 mt-1">
                    Enter your 15-character GSTIN if purchasing for a registered business. It will be printed on your official Tax Invoice.
                  </p>
                </div>
              </div>
            </div>

            {/* Shipping Address Card */}
            <div className="bg-white rounded-3xl p-4 sm:p-8 border border-accent-100 shadow-sm space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap pb-3 border-b border-neutral-100">
                <h2 className="font-serif text-lg font-bold text-neutral-900">
                  2. Delivery Address
                </h2>
                {user && (
                  <span className="text-xs text-neutral-500">
                    Edit or enter any address below
                  </span>
                )}
              </div>

              {/* Saved Addresses Selector for Logged-in User */}
              {user && (
                <div className="p-3.5 sm:p-4 rounded-2xl bg-cream-light/80 border border-accent-200/80 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs font-bold text-neutral-800 uppercase tracking-wider flex items-center gap-1.5">
                      <span>📍</span> Saved Addresses:
                    </span>
                    <button
                      type="button"
                      onClick={handleOpenAddAddress}
                      className="inline-flex items-center gap-1 text-[11px] font-bold text-primary hover:text-primary-dark transition-colors cursor-pointer shrink-0"
                    >
                      <HiOutlinePlus className="w-3.5 h-3.5" />
                      <span>Add New</span>
                    </button>
                  </div>

                  {user.savedAddresses?.length > 0 ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {user.savedAddresses.map((addr, idx) => {
                        const isSelected =
                          formData.street === addr.street && formData.pincode === addr.pincode;
                        return (
                          <div
                            key={addr._id || idx}
                            onClick={() => handleSelectSavedAddress(addr)}
                            className={`p-3 rounded-xl border text-left transition-all cursor-pointer relative group ${
                              isSelected
                                ? 'border-primary bg-white shadow-sm ring-2 ring-primary/20'
                                : 'border-neutral-200 bg-white/70 hover:bg-white hover:border-accent-300'
                            }`}
                          >
                            <div className="flex items-center justify-between text-xs font-bold text-neutral-900 mb-1">
                              <span className="flex items-center gap-1.5">
                                <span>{addr.label || `Address #${idx + 1}`}</span>
                                {addr.isDefault && (
                                  <span className="text-[10px] font-bold text-primary bg-primary/10 px-2 py-0.5 rounded-full">
                                    Default
                                  </span>
                                )}
                              </span>

                              {/* Edit & Delete Actions */}
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={(e) => handleOpenEditAddress(e, addr)}
                                  className="p-1 rounded-md text-neutral-400 hover:text-primary hover:bg-neutral-100 transition-colors"
                                  title="Edit Address"
                                >
                                  <HiOutlinePencilAlt className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => handleDeleteAddress(e, addr)}
                                  className="p-1 rounded-md text-neutral-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                                  title="Delete Address"
                                >
                                  <HiOutlineTrash className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                            <p className="text-xs text-neutral-700 line-clamp-1">{addr.street}</p>
                            <p className="text-[11px] text-neutral-500">
                              {addr.city}, {addr.state} - {addr.pincode}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="flex items-center justify-between text-xs text-neutral-500 py-1">
                      <span>No saved addresses yet. Enter your address below or add one now.</span>
                      <button
                        type="button"
                        onClick={handleOpenAddAddress}
                        className="text-primary font-bold hover:underline"
                      >
                        + Add Address
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-neutral-700 mb-1">
                    House / Flat No., Building & Street Address <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    name="street"
                    required
                    value={formData.street}
                    onChange={handleChange}
                    placeholder="House / Flat no., Apartment, Street name, Area"
                    className="w-full px-4 py-3 rounded-xl border border-accent-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent bg-neutral-50/50"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-neutral-700 mb-1">
                      City <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      name="city"
                      required
                      value={formData.city}
                      onChange={handleChange}
                      placeholder="Enter City / District"
                      className="w-full px-4 py-3 rounded-xl border border-accent-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent bg-neutral-50/50"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-neutral-700 mb-1">
                      State <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      name="state"
                      required
                      value={formData.state}
                      onChange={handleChange}
                      placeholder="Enter State"
                      className="w-full px-4 py-3 rounded-xl border border-accent-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent bg-neutral-50/50"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-neutral-700 mb-1">
                      PIN Code <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      name="pincode"
                      required
                      maxLength={6}
                      value={formData.pincode}
                      onChange={handleChange}
                      placeholder="6-digit PIN code"
                      className="w-full px-4 py-3 rounded-xl border border-accent-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent bg-neutral-50/50"
                    />
                  </div>
                </div>

                {/* Option to Save Address for Future Use */}
                <label className="flex items-start gap-3 p-3.5 rounded-2xl bg-cream-light/60 border border-accent-200/60 cursor-pointer text-xs font-medium text-neutral-700 transition-colors hover:bg-cream-light">
                  <input
                    type="checkbox"
                    name="saveInfo"
                    checked={formData.saveInfo}
                    onChange={handleChange}
                    className="h-4 w-4 mt-0.5 rounded border-accent-300 text-primary focus:ring-primary shrink-0"
                  />
                  <div>
                    <span className="font-bold text-neutral-900 block">
                      {user
                        ? 'Save & update this address and numbers in my profile for future orders'
                        : 'Save this address and contact numbers on this browser for future orders'}
                    </span>
                    <p className="text-[11px] text-neutral-500 mt-0.5">
                      {user
                        ? 'Your account profile will be updated so your next checkout will pre-fill these details automatically.'
                        : 'Stores your address securely on this device so you will not have to type it again.'}
                    </p>
                  </div>
                </label>
              </div>
            </div>

            {/* Payment Method Card */}
            <div className="bg-white rounded-3xl p-4 sm:p-8 border border-accent-100 shadow-sm space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap pb-3 border-b border-neutral-100">
                <h2 className="font-serif text-lg font-bold text-neutral-900">
                  3. Select Payment Method
                </h2>
                <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200 flex items-center gap-1 shrink-0">
                  <HiOutlineShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                  100% Secure Checkout
                </span>
              </div>

              <div className="space-y-3">
                {/* Option 1: Razorpay Instant Online Payment */}
                <label className={`flex items-start justify-between gap-3 p-3.5 sm:p-4 rounded-2xl border-2 transition-all cursor-pointer ${
                  formData.paymentMethod === 'razorpay'
                    ? 'border-primary bg-primary-50/40 shadow-xs ring-2 ring-primary/20'
                    : 'border-neutral-200 hover:border-accent-300 bg-white'
                }`}>
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <input
                      type="radio"
                      name="paymentMethod"
                      value="razorpay"
                      checked={formData.paymentMethod === 'razorpay'}
                      onChange={handleChange}
                      className="h-4 w-4 mt-1 text-primary focus:ring-primary cursor-pointer shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <strong className="text-sm text-neutral-900 font-bold">
                          Online Payment (UPI, Cards, NetBanking, Wallets)
                        </strong>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-primary/10 text-primary uppercase">
                          ⚡ Instant Confirmation
                        </span>
                      </div>
                      <p className="text-xs text-neutral-500 mt-0.5">
                        Google Pay, PhonePe, Paytm, BHIM UPI, Credit/Debit Cards (Visa, Mastercard, RuPay), NetBanking
                      </p>
                      <div className="flex items-center gap-2 mt-2 text-[11px] font-semibold text-neutral-600 flex-wrap">
                        <span className="px-2 py-0.5 bg-neutral-100 rounded text-neutral-700 border border-neutral-200 text-[10px]">UPI</span>
                        <span className="px-2 py-0.5 bg-neutral-100 rounded text-neutral-700 border border-neutral-200 text-[10px]">Cards</span>
                        <span className="px-2 py-0.5 bg-neutral-100 rounded text-neutral-700 border border-neutral-200 text-[10px]">NetBanking</span>
                        <span className="text-accent-800 text-[10px] font-bold">via Razorpay Gateway</span>
                      </div>
                    </div>
                  </div>
                  {formData.paymentMethod === 'razorpay' && (
                    <HiOutlineCheckCircle className="w-5 h-5 text-primary shrink-0 mt-0.5" />
                  )}
                </label>

                {/* Option 2: Cash on Delivery / UPI at Doorstep */}
                <div
                  className={`rounded-2xl border-2 transition-all overflow-hidden ${
                    isCodDisabled
                      ? 'border-neutral-200 bg-neutral-100/70 opacity-80 cursor-not-allowed'
                      : formData.paymentMethod === 'cod'
                      ? 'border-primary bg-primary-50/40 shadow-xs ring-2 ring-primary/20'
                      : 'border-neutral-200 hover:border-accent-300 bg-white'
                  }`}
                >
                  <label
                    className={`flex items-start justify-between gap-3 p-3.5 sm:p-4 ${
                      isCodDisabled ? 'cursor-not-allowed' : 'cursor-pointer'
                    }`}
                  >
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="cod"
                        disabled={isCodDisabled}
                        checked={formData.paymentMethod === 'cod'}
                        onChange={(e) => {
                          if (!isCodDisabled) handleChange(e);
                        }}
                        className={`h-4 w-4 mt-1 shrink-0 ${
                          isCodDisabled
                            ? 'text-neutral-400 cursor-not-allowed opacity-50'
                            : 'text-primary focus:ring-primary cursor-pointer'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <strong
                            className={`text-sm font-bold block ${
                              isCodDisabled ? 'text-neutral-500' : 'text-neutral-900'
                            }`}
                          >
                            Cash on Delivery / UPI at Doorstep
                          </strong>
                          {isCodDisabled ? (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-neutral-200 text-neutral-600 uppercase tracking-wide">
                              Not Available
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 uppercase tracking-wide">
                              Available
                            </span>
                          )}
                        </div>
                        <p className={`text-xs mt-0.5 ${isCodDisabled ? 'text-neutral-400' : 'text-neutral-500'}`}>
                          Pay with GooglePay, PhonePe, Paytm QR or Cash when your parcel arrives
                        </p>
                      </div>
                    </div>
                    {!isCodDisabled && formData.paymentMethod === 'cod' && (
                      <HiOutlineCheckCircle className="w-5 h-5 text-primary shrink-0 mt-0.5" />
                    )}
                  </label>

                  {/* Amazon & Flipkart style note when COD is disabled */}
                  {isCodDisabled && (
                    <div className="px-4 pb-4 pt-1 border-t border-neutral-200/70 bg-amber-50/70">
                      <div className="flex items-start gap-2.5 pt-2">
                        <HiOutlineExclamationCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                        <div className="space-y-1.5 flex-1 min-w-0">
                          <p className="font-bold text-xs text-amber-950">
                            Cash on Delivery is unavailable for this order
                          </p>
                          <p className="text-[11px] text-amber-800 leading-relaxed">
                            Some product{codDisabledItems.length === 1 ? '' : 's'} in your cart do not accept Cash on Delivery:
                          </p>
                          <div className="space-y-1.5">
                            {codDisabledItems.map((item, idx) => (
                              <div
                                key={idx}
                                className="flex items-center justify-between gap-2 bg-white px-3 py-1.5 rounded-xl border border-amber-200 text-[11px] shadow-2xs"
                              >
                                <span className="font-semibold text-neutral-800 truncate">
                                  • {item.title} {item.size && item.size.toLowerCase() !== 'no size' && `(${item.size})`}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    handleRemoveFromCheckout(item);
                                  }}
                                  className="inline-flex items-center gap-1 text-[10px] font-bold text-red-600 hover:text-red-700 bg-red-50 hover:bg-red-100 px-2 py-0.5 rounded-md border border-red-200 transition-colors cursor-pointer shrink-0"
                                  title="Remove this product to enable COD"
                                >
                                  <HiOutlineTrash className="w-3 h-3" />
                                  <span>Remove</span>
                                </button>
                              </div>
                            ))}
                          </div>
                          <p className="text-[11px] text-amber-700 pt-0.5 italic">
                            Remove {codDisabledItems.length === 1 ? 'this product' : 'these products'} to enable Cash on Delivery for other items in your cart, or pay online securely to complete your order.
                          </p>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Right Column: Order Summary */}
          <div className="lg:col-span-5 min-w-0 bg-white rounded-3xl p-4 sm:p-8 border border-accent-100 shadow-sm space-y-6 lg:sticky lg:top-24">
            <h2 className="font-serif text-xl font-bold text-neutral-900 pb-3 border-b border-neutral-100 flex items-center justify-between gap-2">
              <span>Order Summary</span>
              <span className="text-xs font-semibold text-accent-700 font-sans shrink-0">
                {availableItems.length} {availableItems.length === 1 ? 'Design' : 'Designs'}
              </span>
            </h2>

            {/* Out of Stock Notice */}
            {outOfStockCount > 0 && (
              <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-950 flex items-start gap-2.5">
                <HiOutlineExclamationCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold">
                    {outOfStockCount} {outOfStockCount === 1 ? 'item' : 'items'} out of stock
                  </span>
                  <p className="text-[11px] text-amber-800 mt-0.5">
                    Excluded from your order and total. Only in-stock items are processed.
                  </p>
                </div>
              </div>
            )}

            {/* Items list preview */}
            <div className="max-h-64 overflow-y-auto divide-y divide-neutral-100 pr-1 space-y-3">
              {availableItems.map((item, idx) => (
                <div key={idx} className="pt-3 first:pt-0 flex items-center gap-3.5 group">
                  <img
                    src={getImageUrl(item.image)}
                    alt={item.title}
                    onError={handleImageError}
                    className="w-14 h-16 object-cover object-top rounded-xl border border-accent-100 bg-neutral-50 shrink-0"
                  />
                  <div className="flex-1 min-w-0">
                    <h4 className="text-xs font-bold text-neutral-900 truncate">{item.title}</h4>
                    <p className="text-[11px] text-neutral-500">
                      Qty: {item.quantity} {item.size && item.size.toLowerCase() !== 'no size' && `• Size: ${item.size}`} {item.color && `• Color: ${item.color}`}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                      {item.acceptCashOnDelivery === false && (
                        <span className="inline-block text-[10px] font-semibold text-amber-800 bg-amber-50 px-1.5 py-0.2 rounded border border-amber-200">
                          Online Payment Only
                        </span>
                      )}
                      {((item.product?.gstRate !== null && item.product?.gstRate !== undefined) || (item.gstRate !== null && item.gstRate !== undefined)) && (
                        <span className="inline-block text-[10px] font-bold text-amber-900 bg-amber-50 px-1.5 py-0.2 rounded border border-amber-200">
                          GST: {item.product?.gstRate ?? item.gstRate}%
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-neutral-900 font-numeric">
                      {formatPrice(item.price * item.quantity)}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRemoveFromCheckout(item)}
                      className="p-1.5 text-neutral-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                      title="Remove item from bag"
                    >
                      <HiOutlineTrash className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Calculations */}
            <div className="border-t border-neutral-100 pt-4 space-y-2.5 text-sm">
              <div className="flex justify-between text-neutral-600">
                <span>Subtotal</span>
                <span className="font-bold text-neutral-900 font-numeric">{formatPrice(subtotal)}</span>
              </div>

              {(estimatedGst > 0 || gstPercentage > 0) && (
                <div className="bg-neutral-50/80 rounded-xl p-2.5 space-y-1.5 border border-neutral-200/60 text-xs">
                  <div className="flex justify-between text-neutral-500">
                    <span>Taxable Amount (Excl. Tax)</span>
                    <span className="font-medium text-neutral-700 font-numeric">{formatPrice(taxableSubtotal)}</span>
                  </div>
                  <div className="flex justify-between text-neutral-500">
                    <span>Estimated GST {hasCustomGstItem ? `(Item-specific / ${effectiveGstDisplayRate}%)` : `(${gstPercentage}%)`}</span>
                    <span className="font-medium text-neutral-700 font-numeric">{formatPrice(estimatedGst)}</span>
                  </div>
                  {/* 3 GST Types: CGST + SGST (within Tamil Nadu) or IGST (Inter-state) */}
                  {(() => {
                    const st = (formData.state || '').trim().toLowerCase();
                    const isInterState = Boolean(st && !st.includes('tamil nadu') && !st.includes('tamilnadu') && !st.includes('tn') && !st.includes('chennai'));
                    if (isInterState) {
                      return (
                        <div className="flex justify-between text-[11px] text-neutral-400 pl-2 border-l border-primary/30">
                          <span>• IGST (Inter-State Tax)</span>
                          <span className="font-numeric">{formatPrice(estimatedGst)}</span>
                        </div>
                      );
                    }
                    return (
                      <>
                        <div className="flex justify-between text-[11px] text-neutral-400 pl-2 border-l border-primary/30">
                          <span>• CGST (Central Tax 50%)</span>
                          <span className="font-numeric">{formatPrice(estimatedGst / 2)}</span>
                        </div>
                        <div className="flex justify-between text-[11px] text-neutral-400 pl-2 border-l border-primary/30">
                          <span>• SGST (State Tax 50%)</span>
                          <span className="font-numeric">{formatPrice(estimatedGst / 2)}</span>
                        </div>
                      </>
                    );
                  })()}
                </div>
              )}

              <div className="flex justify-between text-neutral-600">
                <span>Delivery Charge</span>
                <span className="font-bold text-neutral-900 font-numeric">
                  {!settingsLoaded ? (
                    <span className="inline-block w-14 h-4 bg-neutral-200/80 rounded animate-pulse" />
                  ) : isFreeShipping ? (
                    <span className="text-emerald-700 text-xs font-bold uppercase font-sans">FREE</span>
                  ) : (
                    formatPrice(shippingCharge)
                  )}
                </span>
              </div>

              {formData.gstNumber && formData.gstNumber.trim().length >= 3 && (
                <div className="flex items-center justify-between text-xs bg-emerald-50 text-emerald-800 px-2.5 py-1.5 rounded-lg border border-emerald-200/80">
                  <span className="font-medium">GSTIN on Invoice:</span>
                  <span className="font-mono font-bold tracking-wider">{formData.gstNumber.trim().toUpperCase()}</span>
                </div>
              )}

              <div className="border-t border-neutral-100 pt-3 flex justify-between items-baseline text-base">
                <div>
                  <span className="font-bold text-neutral-900 block">Total Payable</span>
                  {(estimatedGst > 0 || gstPercentage > 0) && (
                    <span className="text-[11px] text-neutral-500 block font-normal">
                      {hasCustomGstItem
                        ? '(Inclusive of item-specific GST slabs & taxes)'
                        : `(Inclusive of ${gstPercentage}% GST & taxes)`}
                    </span>
                  )}
                </div>
                <span className="font-numeric text-2xl sm:text-3xl font-extrabold text-primary tracking-tight">
                  {!settingsLoaded ? (
                    <span className="inline-block w-20 h-6 bg-neutral-200/80 rounded animate-pulse" />
                  ) : (
                    formatPrice(grandTotal)
                  )}
                </span>
              </div>
            </div>

            {/* Submit Button */}
            <button
              type="submit"
              disabled={submitting || !settingsLoaded}
              className="w-full py-3.5 sm:py-4 px-4 sm:px-6 rounded-2xl bg-primary hover:bg-primary-light text-white font-bold text-xs sm:text-sm flex items-center justify-center gap-2 flex-wrap shadow-xl hover:shadow-2xl transition-all transform hover:-translate-y-0.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer text-center"
            >
              {submitting ? (
                <>
                  <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  <span>
                    {formData.paymentMethod === 'razorpay' ? 'Opening Secure Payment Gateway...' : 'Confirming Order... Please wait'}
                  </span>
                </>
              ) : !settingsLoaded ? (
                <span>Loading checkout rates...</span>
              ) : formData.paymentMethod === 'razorpay' ? (
                <>
                  <HiOutlineLockClosed className="w-4 h-4 text-accent-300" />
                  <span>Pay Securely • <strong className="font-numeric font-bold">{formatPrice(grandTotal)}</strong></span>
                  <HiArrowRight className="w-4 h-4" />
                </>
              ) : (
                <>
                  <HiOutlineShoppingBag className="w-4 h-4 text-accent-300" />
                  <span>Place Cash on Delivery Order • <strong className="font-numeric font-bold">{formatPrice(grandTotal)}</strong></span>
                  <HiArrowRight className="w-4 h-4" />
                </>
              )}
            </button>

            {(!isPhoneValid || !isEmailValid) && (
              <p className="text-center text-[11px] font-semibold text-amber-800 bg-amber-50 py-2 px-3 rounded-xl border border-amber-200/80 flex items-center justify-center gap-1.5">
                <HiOutlineExclamationCircle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>Valid 10-digit mobile number and email address are required to place order.</span>
              </p>
            )}

            <p className="text-center text-[11px] text-neutral-500 leading-normal px-1">
              By confirming this order, you agree to Friends Collections&apos;{' '}
              <Link to="/terms" target="_blank" rel="noopener noreferrer" className="text-primary font-medium underline hover:text-primary-light">Terms of Service</Link>,{' '}
              <Link to="/privacy" target="_blank" rel="noopener noreferrer" className="text-primary font-medium underline hover:text-primary-light">Privacy Policy</Link>, and{' '}
              <Link to="/returns" target="_blank" rel="noopener noreferrer" className="text-primary font-medium underline hover:text-primary-light">Return & Refund Policy</Link>.
            </p>

            <div className="flex items-center justify-center gap-2 text-[11px] text-neutral-500 pt-1">
              <HiOutlineShieldCheck className="w-4 h-4 text-emerald-600" />
              <span>Safe & Secure • Direct Store Fulfillment by Friends Collections</span>
            </div>
          </div>
        </form>

        {/* Address Modal (Add / Edit) at Checkout */}
        <AddressModal
          isOpen={addressModalOpen}
          onClose={() => setAddressModalOpen(false)}
          address={selectedAddressForEdit}
          onSuccess={handleAddressSuccess}
          defaultPhone={formData.phone || user?.phone || ''}
          defaultSecondaryPhone={formData.secondaryPhone || user?.secondaryPhone || ''}
        />
      </div>
    </div>
  );
};

export default Checkout;
