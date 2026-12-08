const mongoose = require('mongoose');
const Product = require('../models/Product');
const Category = require('../models/Category');
const Settings = require('../models/Settings');
const { uploadAndProcessImage, deleteMultipleCloudinaryImages } = require('../config/cloudinary');
const { getHiddenDepartments, getExcludedCategoryIds } = require('../utils/settingsHelper');
const { escapeRegex, parsePagination, sanitizeHttpUrl } = require('../utils/securityHelpers');
const { fuzzySearchCatalog } = require('../utils/fuzzySearch');
const { logAudit } = require('../utils/auditLogger');

/**
 * Safely parses JSON form-data strings; returns null + attaches parseError flag if malformed.
 */
const safeJsonParse = (raw, fallback) => {
  if (raw === undefined || raw === null || raw === '') return { ok: true, data: fallback };
  if (typeof raw !== 'string') return { ok: true, data: raw };
  try {
    return { ok: true, data: JSON.parse(raw) };
  } catch {
    return { ok: false, data: fallback };
  }
};

/**
 * Explicit field allowlist sanitizer for product variants (prevents mass assignment).
 */
const sanitizeVariant = (v, imagesList, hasSizes = true) => {
  const rawList = Array.isArray(v?.images) && v.images.length > 0
    ? v.images
    : (v?.image ? [v.image] : []);
  const resolveRef = (ref) => {
    if (!ref || typeof ref !== 'string') return '';
    const m = ref.match(/^__photo_(\d+)__$/);
    return m ? (imagesList[parseInt(m[1], 10)] || '') : ref;
  };
  const resolvedList = rawList.map(resolveRef).filter(Boolean);
  const primaryImage = resolveRef(v?.image) || resolvedList[0] || '';
  if (primaryImage && !resolvedList.includes(primaryImage)) {
    resolvedList.unshift(primaryImage);
  }
  const cleanStock = Math.max(0, Number.parseInt(v?.stock, 10) || 0);
  const out = {
    size: hasSizes === false ? '' : String(v?.size || '').trim().slice(0, 40),
    color: String(v?.color || '').trim().slice(0, 60),
    stock: cleanStock,
    image: primaryImage,
    images: resolvedList
  };
  if (v?.sku !== undefined) out.sku = String(v.sku || '').trim().slice(0, 60);
  if (v?.price !== undefined && v.price !== null && v.price !== '' && Number(v.price) > 0) {
    out.price = Number(v.price);
  }
  return out;
};

// @desc    Get all products (public)
// @route   GET /api/products
exports.getProducts = async (req, res, next) => {
  try {
    const hiddenDepartments = await getHiddenDepartments();
    const { category, subcategory, gender, search, sort, minPrice, maxPrice, inStock, color, size, tag, collection } = req.query;
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 12, maxLimit: 100 });
    const query = { isActive: true };
    const andConditions = [];

    // Gender filter (women, men, unisex, kids)
    if (gender && gender !== 'all') {
      const qGender = gender.toLowerCase();
      if (hiddenDepartments.includes(qGender)) {
        return res.json({ products: [], page: 1, pages: 0, total: 0 });
      }
      query.gender = { $in: [qGender, 'unisex'] };
    } else if (hiddenDepartments.length > 0) {
      query.gender = { $nin: hiddenDepartments };
    }

    // Collect all inactive categories and categories belonging to hidden departments (cached)
    const excludedCatIds = await getExcludedCategoryIds();

    // Category filter
    if (category) {
      const cat = await Category.findOne({ slug: category });
      if (cat) {
        if (
          cat.isActive === false ||
          (cat.gender && hiddenDepartments.includes(cat.gender.toLowerCase())) ||
          excludedCatIds.includes(cat._id.toString())
        ) {
          return res.json({ products: [], page: 1, pages: 0, total: 0 });
        }
        query.category = cat._id;
      } else if (category.match(/^[0-9a-fA-F]{24}$/)) {
        if (excludedCatIds.includes(category)) {
          return res.json({ products: [], page: 1, pages: 0, total: 0 });
        }
        query.category = category;
      }
    } else if (excludedCatIds.length > 0) {
      query.category = { $nin: excludedCatIds };
    }

    // Subcategory filter
    if (subcategory) {
      const sub = await Category.findOne({ slug: subcategory });
      if (sub) {
        if (
          sub.isActive === false ||
          (sub.gender && hiddenDepartments.includes(sub.gender.toLowerCase())) ||
          excludedCatIds.includes(sub._id.toString())
        ) {
          return res.json({ products: [], page: 1, pages: 0, total: 0 });
        }
        query.subcategory = sub._id;
      } else if (subcategory.match(/^[0-9a-fA-F]{24}$/)) {
        if (excludedCatIds.includes(subcategory)) {
          return res.json({ products: [], page: 1, pages: 0, total: 0 });
        }
        query.subcategory = subcategory;
      }
    } else if (excludedCatIds.length > 0) {
      query.subcategory = { $nin: excludedCatIds };
    }

    // In-Stock only filter (Flipkart style)
    if (inStock === 'true') {
      query.stock = { $gt: 0 };
    }

    // Color filter
    if (color) {
      query.colors = { $in: [color] };
    }

    // Size filter
    if (size) {
      query.sizes = { $in: [size] };
    }

    // Search (fast exact substring first, bounded to 60 chars)
    const trimmedSearch = search && typeof search === 'string' ? search.trim().slice(0, 60) : '';
    if (trimmedSearch) {
      const escaped = escapeRegex(trimmedSearch);
      const regex = new RegExp(escaped, 'i');
      andConditions.push({
        $or: [
          { title: regex },
          { tags: regex },
          { colors: regex },
          { description: regex }
        ]
      });
    }

    // Price range
    if (minPrice || maxPrice) {
      query.price = {};
      if (minPrice) query.price.$gte = Number(minPrice);
      if (maxPrice) query.price.$lte = Number(maxPrice);
    }

    // Preserve base filter query before tag/collection constraints for smart trending fallback
    const baseFilterQuery = { ...query };

    // Optional curated button collection from Admin Homepage Curation (?collection=trendingSection|newArrivalsSection)
    const rawCollection = typeof collection === 'string' ? collection.trim() : '';
    const collectionKey =
      rawCollection === 'new-arrivals' || rawCollection === 'newArrivalsSection'
        ? 'newArrivalsSection'
        : rawCollection === 'trending' || rawCollection === 'trendingSection'
        ? 'trendingSection'
        : '';

    let curatedOrderIds = null;
    let collectionTitle = '';
    if (collectionKey) {
      const curationDoc = await Settings.findOne({ key: 'homepageCuration' }).lean();
      const secCfg = curationDoc?.value?.[collectionKey];
      collectionTitle = secCfg?.ctaText || secCfg?.title || '';
      const rawIds =
        Array.isArray(secCfg?.ctaProductIds) && secCfg.ctaProductIds.length > 0
          ? secCfg.ctaProductIds
          : secCfg?.ctaResultType === 'custom_products' && Array.isArray(secCfg?.selectedProductIds)
          ? secCfg.selectedProductIds
          : [];
      const validIds = rawIds.map((id) => String(id)).filter((id) => mongoose.isValidObjectId(id));
      if (validIds.length > 0) {
        curatedOrderIds = validIds;
        query._id = { $in: validIds };
      }
    }

    // Tag filter ("trending" includes featured items as well as trending tags)
    const cleanTag = typeof tag === 'string' ? tag.trim() : '';
    const isTrendingQuery = cleanTag.toLowerCase() === 'trending';
    if (cleanTag) {
      if (isTrendingQuery) {
        andConditions.push({
          $or: [{ tags: { $in: ['trending', 'Trending'] } }, { isFeatured: true }]
        });
      } else {
        query.tags = { $in: [cleanTag] };
      }
    }

    if (andConditions.length > 0) {
      query.$and = andConditions;
    }

    // Sort
    let sortOption = { createdAt: -1 };
    if (sort === 'price-asc' || sort === 'price-low') sortOption = { price: 1 };
    else if (sort === 'price-desc' || sort === 'price-high') sortOption = { price: -1 };
    else if (sort === 'popular') sortOption = { views: -1 };
    else if (sort === 'newest') sortOption = { createdAt: -1 };

    let total = 0;
    let products = [];
    let smartFallback = false;

    if (curatedOrderIds && (!sort || sort === 'newest' || sort === 'relevance')) {
      const matchedCurated = await Product.find(query)
        .select('-description')
        .populate('category', 'name slug gender')
        .populate('subcategory', 'name slug')
        .lean();
      const mapById = new Map(matchedCurated.map((p) => [String(p._id), p]));
      const ordered = curatedOrderIds.map((id) => mapById.get(id)).filter(Boolean);
      total = ordered.length;
      products = ordered.slice(skip, skip + limit);
    } else {
      [total, products] = await Promise.all([
        Product.countDocuments(query),
        Product.find(query)
          .select('-description')
          .populate('category', 'name slug gender')
          .populate('subcategory', 'name slug')
          .sort(sortOption)
          .skip(skip)
          .limit(limit)
          .lean()
      ]);
    }

    let fuzzyMatched = false;
    if (total === 0 && trimmedSearch.length >= 2) {
      const fuzzy = await fuzzySearchCatalog({
        queryText: trimmedSearch,
        filters: {
          hiddenDepartments,
          excludedCatIds,
          qGender: gender && gender !== 'all' ? gender.toLowerCase() : '',
          categoryId: typeof query.category === 'string' || query.category?._bsontype ? String(query.category) : '',
          subcategoryId: typeof query.subcategory === 'string' || query.subcategory?._bsontype ? String(query.subcategory) : '',
          inStock: inStock === 'true',
          color: color || '',
          size: size || '',
          minPrice: minPrice ? Number(minPrice) : null,
          maxPrice: maxPrice ? Number(maxPrice) : null,
          tag: cleanTag || ''
        },
        sort: sort || 'relevance',
        skip,
        limit
      });
      if (fuzzy.total > 0) {
        total = fuzzy.total;
        products = fuzzy.products;
        fuzzyMatched = true;
      }
    }

    // Smart Fallback: Never leave "View All Trending" (or curated collections) blank when untagged/unfeatured.
    // Fall back to in-stock products (sorted by popularity/newest), then all visible store items.
    if (total === 0 && !trimmedSearch && (isTrendingQuery || Boolean(collectionKey))) {
      const inStockFallback = { ...baseFilterQuery, stock: { $gt: 0 } };
      [total, products] = await Promise.all([
        Product.countDocuments(inStockFallback),
        Product.find(inStockFallback)
          .select('-description')
          .populate('category', 'name slug gender')
          .populate('subcategory', 'name slug')
          .sort({ views: -1, createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean()
      ]);

      if (total === 0) {
        [total, products] = await Promise.all([
          Product.countDocuments(baseFilterQuery),
          Product.find(baseFilterQuery)
            .select('-description')
            .populate('category', 'name slug gender')
            .populate('subcategory', 'name slug')
            .sort({ views: -1, createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean()
        ]);
      }

      if (total === 0 && (baseFilterQuery.category || baseFilterQuery.gender)) {
        const storeWideInStock = {
          isActive: true,
          stock: { $gt: 0 },
          ...(hiddenDepartments.length > 0 ? { gender: { $nin: hiddenDepartments } } : {}),
          ...(excludedCatIds.length > 0 ? { category: { $nin: excludedCatIds }, subcategory: { $nin: excludedCatIds } } : {})
        };
        [total, products] = await Promise.all([
          Product.countDocuments(storeWideInStock),
          Product.find(storeWideInStock)
            .select('-description')
            .populate('category', 'name slug gender')
            .populate('subcategory', 'name slug')
            .sort({ views: -1, createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean()
        ]);
      }

      if (total > 0) smartFallback = true;
    }

    res.json({
      products,
      page,
      pages: Math.ceil(total / limit),
      total,
      ...(collectionTitle ? { collectionTitle } : {}),
      ...(smartFallback ? { smartFallback: true } : {}),
      ...(fuzzyMatched ? { fuzzyMatched: true } : {})
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get live search suggestions with images (Amazon / Flipkart style)
// @route   GET /api/products/search/suggestions
exports.getSearchSuggestions = async (req, res, next) => {
  try {
    const hiddenDepartments = await getHiddenDepartments();
    const q = (req.query.q || '').trim().slice(0, 60);

    // Default popular suggestions excluding any hidden department
    const defaultSuggestions = [
      { text: 'Pure Silk Sarees', gender: 'women' },
      { text: 'Bridal Lehengas', gender: 'women' },
      { text: 'Designer Kurtis', gender: 'women' },
      { text: 'Men Formal Shirts', gender: 'men' },
      { text: 'Kids Festive Wear', gender: 'kids' }
    ]
      .filter((s) => !hiddenDepartments.includes(s.gender))
      .map((s) => s.text);

    // Collect inactive category IDs (cached)
    const excludedCatIds = await getExcludedCategoryIds();

    if (!q) {
      // Return popular trending dresses when search is focused but empty
      const trendingQuery = { isActive: true, stock: { $gt: 0 } };
      if (hiddenDepartments.length > 0) {
        trendingQuery.gender = { $nin: hiddenDepartments };
      }
      if (excludedCatIds.length > 0) {
        trendingQuery.category = { $nin: excludedCatIds };
        trendingQuery.subcategory = { $nin: excludedCatIds };
      }

      const trending = await Product.find(trendingQuery)
        .populate('category', 'name slug gender')
        .populate('subcategory', 'name slug')
        .sort({ views: -1, createdAt: -1 })
        .limit(6)
        .select('title slug price salePrice images category subcategory gender stock tags')
        .lean();

      return res.json({
        products: trending,
        categories: [],
        suggestions: defaultSuggestions,
        query: ''
      });
    }

    const escaped = escapeRegex(q);
    const regex = new RegExp(escaped, 'i');

    const productQuery = {
      isActive: true,
      $or: [
        { title: regex },
        { tags: regex },
        { colors: regex },
        { description: regex }
      ]
    };
    if (hiddenDepartments.length > 0) {
      productQuery.gender = { $nin: hiddenDepartments };
    }
    if (excludedCatIds.length > 0) {
      productQuery.category = { $nin: excludedCatIds };
      productQuery.subcategory = { $nin: excludedCatIds };
    }

    const categoryQuery = {
      isActive: true,
      name: regex
    };
    if (hiddenDepartments.length > 0) {
      categoryQuery.gender = { $nin: hiddenDepartments };
    }
    if (excludedCatIds.length > 0) {
      categoryQuery._id = { $nin: excludedCatIds };
    }

    let [products, categories, totalCount] = await Promise.all([
      Product.find(productQuery)
        .populate('category', 'name slug gender')
        .populate('subcategory', 'name slug')
        .sort({ stock: -1, views: -1, createdAt: -1 })
        .limit(6)
        .select('title slug price salePrice images category subcategory gender stock tags')
        .lean(),

      Category.find(categoryQuery)
        .limit(4)
        .select('name slug gender parent')
        .lean(),

      Product.countDocuments(productQuery)
    ]);

    // Lightweight in-memory fuzzy/typo-tolerant fallback when exact matches are scarce
    let fuzzyMatched = false;
    if (q.length >= 2 && (products.length < 4 || categories.length === 0)) {
      const fuzzy = await fuzzySearchCatalog({
        queryText: q,
        filters: { hiddenDepartments, excludedCatIds },
        skip: 0,
        limit: 6,
        includeCategories: categories.length < 4,
        categoryLimit: 4
      });

      if (fuzzy.products.length > 0) {
        const seenProdIds = new Set(products.map((p) => String(p._id)));
        for (const fp of fuzzy.products) {
          if (products.length >= 6) break;
          if (!seenProdIds.has(String(fp._id))) {
            products.push(fp);
            seenProdIds.add(String(fp._id));
            fuzzyMatched = true;
          }
        }
        totalCount = Math.max(totalCount, fuzzy.total);
      }

      if (fuzzy.categories.length > 0 && categories.length < 4) {
        const seenCatIds = new Set(categories.map((c) => String(c._id)));
        for (const fc of fuzzy.categories) {
          if (categories.length >= 4) break;
          if (!seenCatIds.has(String(fc._id))) {
            categories.push(fc);
            seenCatIds.add(String(fc._id));
          }
        }
      }
    }

    // Extract relevant matching tags/keywords
    const suggestionsSet = new Set();
    products.forEach((p) => {
      if (Array.isArray(p.tags)) {
        p.tags.forEach((t) => {
          if (t && (t.toLowerCase().includes(q.toLowerCase()) || fuzzyMatched)) {
            suggestionsSet.add(t);
          }
        });
      }
    });

    res.json({
      products,
      categories,
      total: totalCount,
      suggestions: Array.from(suggestionsSet).slice(0, 4),
      query: q,
      ...(fuzzyMatched ? { fuzzyMatched: true } : {})
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get single product by slug
// @route   GET /api/products/:slug
exports.getProduct = async (req, res, next) => {
  try {
    const hiddenDepartments = await getHiddenDepartments();
    const product = await Product.findOne({ slug: req.params.slug, isActive: true })
      .populate('category', 'name slug gender isActive parent')
      .populate('subcategory', 'name slug gender isActive parent')
      .lean();

    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    // If product belongs to a hidden department, deny public access with 404
    if (product.gender && hiddenDepartments.includes(product.gender.toLowerCase())) {
      return res.status(404).json({ message: 'This collection/section is currently unavailable' });
    }
    if (product.category?.gender && hiddenDepartments.includes(product.category.gender.toLowerCase())) {
      return res.status(404).json({ message: 'This collection/section is currently unavailable' });
    }

    // If category or subcategory is inactive, deny public access with 404
    if (product.category && product.category.isActive === false) {
      return res.status(404).json({ message: 'This category is currently unavailable' });
    }
    if (product.subcategory && product.subcategory.isActive === false) {
      return res.status(404).json({ message: 'This subcategory is currently unavailable' });
    }

    // Increment views asynchronously without blocking response
    Product.updateOne({ _id: product._id }, { $inc: { views: 1 } }).catch(() => {});

    res.json(product);
  } catch (error) {
    next(error);
  }
};

// @desc    Get aggregated homepage bundle in a single high-speed database call
// @route   GET /api/products/homepage-bundle
exports.getHomepageBundle = async (req, res, next) => {
  try {
    const Settings = require('../models/Settings');
    const Banner = require('../models/Banner');

    const [categories, featured, newArrivals, settingsRaw, banners] = await Promise.all([
      // 1. Categories
      Category.find({ isActive: true })
        .populate('parent', 'name slug gender isActive')
        .sort({ priority: 1, createdAt: -1 })
        .lean(),

      // 2. Featured / Trending Products
      Product.find({ isActive: true, isFeatured: true })
        .populate('category', 'name slug gender isActive parent')
        .populate('subcategory', 'name slug gender isActive parent')
        .sort({ createdAt: -1 })
        .limit(16)
        .lean(),

      // 3. New Arrivals Products
      Product.find({ isActive: true })
        .populate('category', 'name slug gender isActive parent')
        .populate('subcategory', 'name slug gender isActive parent')
        .sort({ createdAt: -1 })
        .limit(16)
        .lean(),

      // 4. Settings
      Settings.find().lean(),

      // 5. Active Banners
      Banner.find({ isActive: true })
        .sort({ priority: 1 })
        .lean()
    ]);

    const settings = {};
    if (Array.isArray(settingsRaw)) {
      settingsRaw.forEach((s) => {
        if (s && s.key) settings[s.key] = s.value;
      });
    }

    const hiddenDepartments = Array.isArray(settings.hiddenDepartments)
      ? settings.hiddenDepartments.map((g) => (typeof g === 'string' ? g.trim().toLowerCase() : '')).filter(Boolean)
      : [];

    const isDeptHidden = (gender) => gender && hiddenDepartments.includes(gender.toLowerCase());

    const filteredCategories = (categories || []).filter((c) => {
      if (isDeptHidden(c.gender)) return false;
      if (c.parent) {
        if (c.parent.isActive === false) return false;
        if (isDeptHidden(c.parent.gender)) return false;
      }
      return true;
    });

    const isProductVisible = (p) => {
      if (isDeptHidden(p.gender)) return false;
      if (p.category) {
        if (p.category.isActive === false) return false;
        if (isDeptHidden(p.category.gender)) return false;
        if (p.category.parent && p.category.parent.isActive === false) return false;
      }
      if (p.subcategory) {
        if (p.subcategory.isActive === false) return false;
        if (isDeptHidden(p.subcategory.gender)) return false;
      }
      return true;
    };

    let finalCategories = filteredCategories;
    let finalFeatured = (featured || []).filter(isProductVisible).slice(0, 12);
    let finalNewArrivals = (newArrivals || []).filter(isProductVisible).slice(0, 12);

    // Support admin homepage curation (custom items and display order)
    const curation = settings.homepageCuration;
    if (curation && typeof curation === 'object') {
      // 1. Categories Curation
      if (
        curation.categoriesSection?.mode === 'custom' &&
        Array.isArray(curation.categoriesSection.selectedCategoryIds) &&
        curation.categoriesSection.selectedCategoryIds.length > 0
      ) {
        const catIdOrder = curation.categoriesSection.selectedCategoryIds.map((id) => String(id));
        const catMap = new Map((categories || []).map((c) => [String(c._id), c]));

        const missingCatIds = catIdOrder.filter((id) => !catMap.has(id));
        if (missingCatIds.length > 0) {
          const extraCats = await Category.find({ _id: { $in: missingCatIds }, isActive: true })
            .populate('parent', 'name slug gender isActive')
            .lean();
          extraCats.forEach((c) => catMap.set(String(c._id), c));
        }

        const orderedCats = catIdOrder
          .map((id) => catMap.get(id))
          .filter(Boolean)
          .filter((c) => !isDeptHidden(c.gender));

        if (orderedCats.length > 0) {
          finalCategories = orderedCats;
        }
      }

      // 2. Trending Products Curation
      if (
        curation.trendingSection?.mode === 'custom' &&
        Array.isArray(curation.trendingSection.selectedProductIds) &&
        curation.trendingSection.selectedProductIds.length > 0
      ) {
        const prodIdOrder = curation.trendingSection.selectedProductIds.map((id) => String(id));
        const curProducts = await Product.find({ _id: { $in: prodIdOrder }, isActive: true })
          .populate('category', 'name slug gender isActive parent')
          .populate('subcategory', 'name slug gender isActive parent')
          .lean();
        const curMap = new Map(curProducts.map((p) => [String(p._id), p]));
        const ordered = prodIdOrder
          .map((id) => curMap.get(id))
          .filter(Boolean)
          .filter(isProductVisible);
        if (ordered.length > 0) {
          finalFeatured = ordered;
        }
      }

      // 3. New Arrivals Products Curation
      if (
        curation.newArrivalsSection?.mode === 'custom' &&
        Array.isArray(curation.newArrivalsSection.selectedProductIds) &&
        curation.newArrivalsSection.selectedProductIds.length > 0
      ) {
        const prodIdOrder = curation.newArrivalsSection.selectedProductIds.map((id) => String(id));
        const curProducts = await Product.find({ _id: { $in: prodIdOrder }, isActive: true })
          .populate('category', 'name slug gender isActive parent')
          .populate('subcategory', 'name slug gender isActive parent')
          .lean();
        const curMap = new Map(curProducts.map((p) => [String(p._id), p]));
        const ordered = prodIdOrder
          .map((id) => curMap.get(id))
          .filter(Boolean)
          .filter(isProductVisible);
        if (ordered.length > 0) {
          finalNewArrivals = ordered;
        }
      }
    }

    res.json({
      categories: finalCategories,
      featured: finalFeatured,
      newArrivals: finalNewArrivals,
      settings: settings || {},
      banners: banners || []
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get featured products
// @route   GET /api/products/featured/list
exports.getFeatured = async (req, res, next) => {
  try {
    const hiddenDepartments = await getHiddenDepartments();
    const filter = { isActive: true, isFeatured: true };
    if (hiddenDepartments.length > 0) {
      filter.gender = { $nin: hiddenDepartments };
    }

    const products = await Product.find(filter)
      .populate('category', 'name slug gender')
      .populate('subcategory', 'name slug')
      .sort({ createdAt: -1 })
      .limit(24)
      .lean();
    res.json(products);
  } catch (error) {
    next(error);
  }
};

// @desc    Get related products
// @route   GET /api/products/:slug/related
exports.getRelated = async (req, res, next) => {
  try {
    const hiddenDepartments = await getHiddenDepartments();
    const product = await Product.findOne({ slug: req.params.slug }).lean();
    if (!product) return res.status(404).json({ message: 'Product not found' });

    if (product.gender && hiddenDepartments.includes(product.gender.toLowerCase())) {
      return res.json([]);
    }

    const relFilter = {
      category: product.category,
      _id: { $ne: product._id },
      isActive: true
    };
    if (hiddenDepartments.length > 0) {
      relFilter.gender = { $nin: hiddenDepartments };
    }

    const related = await Product.find(relFilter)
      .populate('category', 'name slug gender')
      .populate('subcategory', 'name slug')
      .limit(4)
      .lean();

    res.json(related);
  } catch (error) {
    next(error);
  }
};

// === ADMIN ===

// @desc    Get all products (admin, includes inactive and variants)
// @route   GET /api/products/admin/all
exports.adminGetProducts = async (req, res, next) => {
  try {
    const { search, category, subcategory, gender } = req.query;
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 50, maxLimit: 100 });
    const query = {};

    if (search && typeof search === 'string' && search.trim()) {
      const escaped = escapeRegex(search.trim().slice(0, 80));
      query.$or = [
        { title: { $regex: escaped, $options: 'i' } },
        { tags: { $in: [search.trim().toLowerCase()] } }
      ];
    }
    if (category && mongoose.isValidObjectId(category)) query.category = category;
    if (subcategory && mongoose.isValidObjectId(subcategory)) query.subcategory = subcategory;
    if (gender && gender !== 'all') query.gender = String(gender).toLowerCase();

    const total = await Product.countDocuments(query);
    const products = await Product.find(query)
      .populate('category', 'name slug')
      .populate('subcategory', 'name slug')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    res.json({ products, page, pages: Math.ceil(total / limit), total });
  } catch (error) {
    next(error);
  }
};

const resolveImageRef = (ref, images) => {
  if (!ref || typeof ref !== 'string') return '';
  const match = ref.match(/^__photo_(\d+)__$/);
  if (match) {
    const idx = parseInt(match[1], 10);
    return images[idx] || '';
  }
  return ref;
};

// @desc    Create product with Cloudinary/3:4 processing and variants
// @route   POST /api/products/admin
exports.createProduct = async (req, res, next) => {
  try {
    const { title, description, price, salePrice, category, subcategory, gender, hasSizes, sizes, colors, variants, colorImages, stock, tags, isFeatured, acceptCashOnDelivery, gstRate } = req.body;

    const cleanPrice = Number(price);
    if (!Number.isFinite(cleanPrice) || cleanPrice <= 0) {
      return res.status(400).json({ message: 'Product price must be a positive number.' });
    }
    const cleanSalePrice = (salePrice !== undefined && salePrice !== null && salePrice !== '' && salePrice !== 'null')
      ? Number(salePrice)
      : null;
    if (cleanSalePrice !== null && (!Number.isFinite(cleanSalePrice) || cleanSalePrice <= 0)) {
      return res.status(400).json({ message: 'Sale price must be a positive number.' });
    }
    if (!category || !mongoose.isValidObjectId(category)) {
      return res.status(400).json({ message: 'Valid category ID is required.' });
    }
    const cleanSubcategory = subcategory && subcategory !== 'null' && subcategory !== '' ? subcategory : null;
    if (cleanSubcategory && !mongoose.isValidObjectId(cleanSubcategory)) {
      return res.status(400).json({ message: 'Invalid subcategory ID.' });
    }

    let parsedGstRate = null;
    if (gstRate !== undefined && gstRate !== null && gstRate !== '' && gstRate !== 'null' && gstRate !== 'default') {
      const num = Number(gstRate);
      if (!isNaN(num) && num >= 0 && num <= 100) {
        parsedGstRate = num;
      }
    }

    const variantsRes = safeJsonParse(variants, []);
    const colorImagesRes = safeJsonParse(colorImages, []);
    const sizesRes = safeJsonParse(sizes, []);
    const colorsRes = safeJsonParse(colors, []);
    const tagsRes = safeJsonParse(tags, []);
    if (!variantsRes.ok || !colorImagesRes.ok || !sizesRes.ok || !colorsRes.ok || !tagsRes.ok) {
      return res.status(400).json({ message: 'Malformed JSON in product configuration fields.' });
    }

    const uploadedImages = [];
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const imageUrl = await uploadAndProcessImage(file.buffer, file.originalname);
        uploadedImages.push(imageUrl);
      }
    }

    if (uploadedImages.length === 0) {
      return res.status(400).json({ message: 'Please upload at least one product photo (Cover Photo #1)' });
    }

    let parsedSizes = Array.isArray(sizesRes.data) ? sizesRes.data : [];
    const parsedHasSizes = hasSizes !== undefined
      ? (hasSizes === 'true' || hasSizes === true)
      : (parsedSizes.length > 0 && !parsedSizes.includes('No Size'));

    if (!parsedHasSizes) {
      parsedSizes = [];
    }

    const parsedVariants = Array.isArray(variantsRes.data)
      ? variantsRes.data.map((v) => sanitizeVariant(v, uploadedImages, parsedHasSizes))
      : [];

    const parsedColorImages = Array.isArray(colorImagesRes.data)
      ? colorImagesRes.data.map((ci) => {
          const rawList = Array.isArray(ci.images) && ci.images.length > 0 ? ci.images : (ci.image ? [ci.image] : []);
          const resolvedList = rawList.map((ref) => resolveImageRef(ref, uploadedImages)).filter(Boolean);
          const primaryImage = resolveImageRef(ci.image, uploadedImages) || resolvedList[0] || '';
          if (primaryImage && !resolvedList.includes(primaryImage)) resolvedList.unshift(primaryImage);
          return {
            color: ci.color ? String(ci.color).trim().slice(0, 60) : '',
            image: primaryImage,
            images: resolvedList
          };
        })
      : [];

    let calculatedStock = Math.max(0, Number.parseInt(stock, 10) || 0);
    if (parsedVariants.length > 0) {
      calculatedStock = parsedVariants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0);
    }

    const product = await Product.create({
      title: String(title || '').trim().slice(0, 200),
      description,
      price: cleanPrice,
      salePrice: cleanSalePrice,
      images: uploadedImages,
      category,
      subcategory: cleanSubcategory,
      gender: gender || 'women',
      hasSizes: parsedHasSizes,
      sizes: parsedSizes,
      colors: Array.isArray(colorsRes.data) ? colorsRes.data : [],
      variants: parsedVariants,
      colorImages: parsedColorImages,
      stock: calculatedStock,
      tags: Array.isArray(tagsRes.data) ? tagsRes.data : [],
      isFeatured: isFeatured === 'true' || isFeatured === true,
      acceptCashOnDelivery: acceptCashOnDelivery === 'true' || acceptCashOnDelivery === true,
      gstRate: parsedGstRate
    });

    await logAudit({
      req,
      action: 'ADMIN_CREATE_PRODUCT',
      targetType: 'product',
      targetId: product._id,
      details: { title: product.title, price: product.price, stock: product.stock }
    });

    const populated = await Product.findById(product._id)
      .populate('category', 'name slug')
      .populate('subcategory', 'name slug');
    res.status(201).json(populated);
  } catch (error) {
    next(error);
  }
};

const normVariantKey = (v) =>
  `${String(v?.color || '').trim().toLowerCase()}::${String(v?.size || '').trim().toLowerCase()}`;

function snapshotVariantStocks(variants) {
  const map = new Map();
  if (Array.isArray(variants)) {
    variants.forEach((v) => {
      const k = normVariantKey(v);
      map.set(k, Math.max(map.get(k) || 0, Number(v?.stock) || 0));
    });
  }
  return map;
}

function triggerAutoRestockNotifications(product, prevStock, prevVariantStocks, contextLabel) {
  const restockedVariants = [];
  if (Array.isArray(product.variants)) {
    product.variants.forEach((v) => {
      const newVStock = Number(v?.stock) || 0;
      const prevVStock = prevVariantStocks.get(normVariantKey(v)) || 0;
      if (prevVStock <= 0 && newVStock > 0) {
        restockedVariants.push({
          color: String(v?.color || '').trim(),
          size: String(v?.size || '').trim()
        });
      }
    });
  }
  const becameInStockAtAll = prevStock <= 0 && (Number(product.stock) || 0) > 0;
  if (becameInStockAtAll || restockedVariants.length > 0) {
    const { notifyWaitlistedCustomers } = require('./notificationController');
    notifyWaitlistedCustomers(product._id, '', '', false, {
      becameInStockAtAll,
      restockedVariants
    }).catch((err) => {
      console.error(`Error notifying waitlisted customers in ${contextLabel}:`, err.message);
    });
  }
}

// @desc    Update product with Cloudinary/3:4 processing and variants
// @route   PUT /api/products/admin/:id
exports.updateProduct = async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: 'Product not found' });

    const prevStock = product.stock || 0;
    const prevVariantStocks = snapshotVariantStocks(product.variants);
    const { title, description, price, salePrice, category, subcategory, gender, hasSizes, sizes, colors, variants, colorImages, stock, tags, isFeatured, isActive, acceptCashOnDelivery, existingImages, gstRate } = req.body;

    if (price !== undefined) {
      const p = Number(price);
      if (!Number.isFinite(p) || p <= 0) return res.status(400).json({ message: 'Product price must be positive.' });
      product.price = p;
    }
    if (salePrice !== undefined) {
      if (salePrice === null || salePrice === '' || salePrice === 'null') {
        product.salePrice = null;
      } else {
        const sp = Number(salePrice);
        if (!Number.isFinite(sp) || sp <= 0) return res.status(400).json({ message: 'Sale price must be positive.' });
        product.salePrice = sp;
      }
    }

    const sizesRes = sizes !== undefined ? safeJsonParse(sizes, []) : { ok: true };
    const colorsRes = colors !== undefined ? safeJsonParse(colors, []) : { ok: true };
    const existingRes = existingImages !== undefined ? safeJsonParse(existingImages, []) : { ok: true, data: product.images };
    const colorImagesRes = colorImages !== undefined ? safeJsonParse(colorImages, []) : { ok: true };
    const variantsRes = variants !== undefined ? safeJsonParse(variants, []) : { ok: true };
    const tagsRes = tags !== undefined ? safeJsonParse(tags, []) : { ok: true };
    if (!sizesRes.ok || !colorsRes.ok || !existingRes.ok || !colorImagesRes.ok || !variantsRes.ok || !tagsRes.ok) {
      return res.status(400).json({ message: 'Malformed JSON in product update fields.' });
    }

    if (title) product.title = String(title).trim().slice(0, 200);
    if (description !== undefined) product.description = description;
    if (category) {
      if (!mongoose.isValidObjectId(category)) {
        return res.status(400).json({ message: 'Invalid category ID.' });
      }
      product.category = category;
    }
    if (subcategory !== undefined) {
      const cleanSub = subcategory && subcategory !== 'null' && subcategory !== '' ? subcategory : null;
      if (cleanSub && !mongoose.isValidObjectId(cleanSub)) {
        return res.status(400).json({ message: 'Invalid subcategory ID.' });
      }
      product.subcategory = cleanSub;
    }
    if (gender) product.gender = gender;
    if (hasSizes !== undefined) {
      product.hasSizes = hasSizes === 'true' || hasSizes === true;
    }
    if (sizes !== undefined) {
      const parsedSizes = sizesRes.data;
      if (product.hasSizes === false || (Array.isArray(parsedSizes) && parsedSizes.includes('No Size'))) {
        product.hasSizes = false;
        product.sizes = [];
      } else {
        product.sizes = Array.isArray(parsedSizes) ? parsedSizes : [];
      }
    } else if (product.hasSizes === false) {
      product.sizes = [];
    }
    if (colors) product.colors = Array.isArray(colorsRes.data) ? colorsRes.data : [];

    const keepImages = (Array.isArray(existingRes.data) ? existingRes.data : [])
      .map((u) => sanitizeHttpUrl(u, { allowRelative: true }))
      .filter(Boolean);
    const newImageUrls = [];
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const imageUrl = await uploadAndProcessImage(file.buffer, file.originalname);
        newImageUrls.push(imageUrl);
      }
    }
    const finalImages = [...keepImages, ...newImageUrls];
    if (finalImages.length === 0) {
      return res.status(400).json({ message: 'A product must have at least one photo remaining' });
    }
    product.images = finalImages;

    if (colorImages !== undefined && Array.isArray(colorImagesRes.data)) {
      product.colorImages = colorImagesRes.data.map((ci) => {
        const rawList = Array.isArray(ci.images) && ci.images.length > 0 ? ci.images : (ci.image ? [ci.image] : []);
        const resolvedList = rawList.map((ref) => resolveImageRef(ref, finalImages)).filter(Boolean);
        const primaryImage = resolveImageRef(ci.image, finalImages) || resolvedList[0] || '';
        if (primaryImage && !resolvedList.includes(primaryImage)) resolvedList.unshift(primaryImage);
        return {
          color: ci.color ? String(ci.color).trim().slice(0, 60) : '',
          image: primaryImage,
          images: resolvedList
        };
      });
    }

    if (variants !== undefined && Array.isArray(variantsRes.data)) {
      product.variants = variantsRes.data.map((v) => sanitizeVariant(v, finalImages, product.hasSizes));
      if (product.variants.length > 0) {
        product.stock = product.variants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0);
      } else if (stock !== undefined) {
        product.stock = Math.max(0, Number.parseInt(stock, 10) || 0);
      }
    } else if (stock !== undefined) {
      product.stock = Math.max(0, Number.parseInt(stock, 10) || 0);
    }

    if (tags) product.tags = Array.isArray(tagsRes.data) ? tagsRes.data : [];
    if (isFeatured !== undefined) product.isFeatured = isFeatured === 'true' || isFeatured === true;
    if (isActive !== undefined) product.isActive = isActive === 'true' || isActive === true;
    if (acceptCashOnDelivery !== undefined) {
      product.acceptCashOnDelivery = acceptCashOnDelivery === 'true' || acceptCashOnDelivery === true;
    }
    if (gstRate !== undefined) {
      if (gstRate === null || gstRate === '' || gstRate === 'null' || gstRate === 'default') {
        product.gstRate = null;
      } else {
        const num = Number(gstRate);
        if (!isNaN(num) && num >= 0 && num <= 100) {
          product.gstRate = num;
        }
      }
    }

    await product.save();
    await logAudit({
      req,
      action: 'ADMIN_UPDATE_STOCK',
      targetType: 'product',
      targetId: product._id,
      details: { prevStock, newStock: product.stock }
    });

    // Automatically alert waitlisted customers if total stock or any specific variant went 0 -> >0
    triggerAutoRestockNotifications(product, prevStock, prevVariantStocks, 'updateProduct');

    const populated = await Product.findById(product._id)
      .populate('category', 'name slug')
      .populate('subcategory', 'name slug');
    res.json(populated);
  } catch (error) {
    next(error);
  }
};

// @desc    Quick adjust stock (admin)
// @route   PATCH /api/products/admin/:id/stock
exports.updateStock = async (req, res, next) => {
  try {
    const { stock, delta } = req.body;
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: 'Product not found' });

    const prevStock = product.stock || 0;
    const prevVariantStocks = snapshotVariantStocks(product.variants);

    if (delta !== undefined) {
      product.stock = Math.max(0, (product.stock || 0) + Number(delta));
    } else if (stock !== undefined) {
      product.stock = Math.max(0, Number(stock));
    }

    // Sync variant stock if variants exist
    if (product.variants && product.variants.length > 0) {
      if (product.stock === 0) {
        product.variants.forEach((v) => { v.stock = 0; });
      } else if (delta !== undefined && delta > 0) {
        const addPerVariant = Math.floor(delta / product.variants.length);
        const remainder = delta % product.variants.length;
        product.variants.forEach((v, idx) => {
          v.stock = (v.stock || 0) + addPerVariant + (idx < remainder ? 1 : 0);
        });
      }
    }

    await product.save();
    await logAudit({
      req,
      action: 'ADMIN_UPDATE_STOCK',
      targetType: 'product',
      targetId: product._id,
      details: { prevStock, newStock: product.stock }
    });

    // Automatically alert waitlisted customers if total stock or any specific variant went 0 -> >0
    triggerAutoRestockNotifications(product, prevStock, prevVariantStocks, 'updateStock');

    res.json({ stock: product.stock, message: 'Stock updated successfully' });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete product (admin)
// @route   DELETE /api/products/admin/:id
exports.deleteProduct = async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: 'Product not found' });

    // Collect all image URLs across general catalog images, color variants, and size variants
    const rawUrls = [
      ...(Array.isArray(product.images) ? product.images : []),
      ...(Array.isArray(product.colorImages)
        ? product.colorImages.flatMap((ci) => [ci?.image, ...(Array.isArray(ci?.images) ? ci.images : [])])
        : []),
      ...(Array.isArray(product.variants)
        ? product.variants.flatMap((v) => [v?.image, ...(Array.isArray(v?.images) ? v.images : [])])
        : [])
    ].filter((u) => typeof u === 'string' && u.trim().length > 0);

    const allImages = Array.from(new Set(rawUrls));

    // Delete the product record from MongoDB
    await Product.findByIdAndDelete(req.params.id);
    await logAudit({
      req,
      action: 'ADMIN_DELETE_PRODUCT',
      targetType: 'product',
      targetId: product._id,
      details: { title: product.title }
    });

    // Safely delete associated images from Cloudinary storage
    if (allImages.length > 0) {
      try {
        const safeToDelete = [];
        for (const imgUrl of allImages) {
          // Ensure the asset is not referenced by any other product in the store
          const isReferencedElsewhere = await Product.exists({
            _id: { $ne: product._id },
            $or: [
              { images: imgUrl },
              { 'colorImages.image': imgUrl },
              { 'colorImages.images': imgUrl },
              { 'variants.image': imgUrl },
              { 'variants.images': imgUrl }
            ]
          });

          if (!isReferencedElsewhere) {
            safeToDelete.push(imgUrl);
          }
        }

        if (safeToDelete.length > 0) {
          await deleteMultipleCloudinaryImages(safeToDelete);
        }
      } catch (cloudErr) {
        console.error('Error cleaning up product images from Cloudinary:', cloudErr?.message || cloudErr);
      }
    }

    res.json({ message: 'Product deleted' });
  } catch (error) {
    next(error);
  }
};

// @desc    Toggle product active visibility (admin)
// @route   PATCH /api/products/admin/:id/toggle
exports.toggleProductStatus = async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: 'Product not found' });

    product.isActive = !product.isActive;
    await product.save();
    await logAudit({
      req,
      action: 'ADMIN_TOGGLE_PRODUCT',
      targetType: 'product',
      targetId: product._id,
      details: { isActive: product.isActive }
    });

    res.json({
      success: true,
      productId: product._id,
      isActive: product.isActive,
      message: `Product "${product.title}" is now ${product.isActive ? 'VISIBLE' : 'HIDDEN'} on store.`
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Toggle product cash on delivery acceptance (admin)
// @route   PATCH /api/products/admin/:id/toggle-cod
exports.toggleProductCod = async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: 'Product not found' });

    product.acceptCashOnDelivery = product.acceptCashOnDelivery === false ? true : false;
    await product.save();
    await logAudit({
      req,
      action: 'ADMIN_TOGGLE_PRODUCT_COD',
      targetType: 'product',
      targetId: product._id,
      details: { acceptCashOnDelivery: product.acceptCashOnDelivery }
    });

    res.json({
      success: true,
      productId: product._id,
      acceptCashOnDelivery: product.acceptCashOnDelivery,
      message: `Cash on Delivery is now ${product.acceptCashOnDelivery ? 'ACCEPTED' : 'DISABLED'} for "${product.title}".`
    });
  } catch (error) {
    next(error);
  }
};

