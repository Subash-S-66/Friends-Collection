const Product = require('../models/Product');
const Category = require('../models/Category');

const INDEX_TTL_MS = 5 * 60 * 1000; // 5 minutes RAM TTL
const MAX_INDEX_PRODUCTS = 2000;
const MAX_QUERY_CHARS = 48;
const MAX_QUERY_TOKENS = 5;
const MAX_WORD_CHARS = 28;

let cachedIndex = null;
let cachedAt = 0;
let inFlightBuild = null;

/**
 * Invalidates the in-memory fuzzy search index (called when admin mutates products/categories/settings).
 */
function invalidateSearchIndex() {
  cachedIndex = null;
  cachedAt = 0;
}

/**
 * Normalizes a string into lowercase alphanumeric tokens bounded by max token count & length.
 */
function tokenize(text, maxTokens = 40) {
  if (!text || typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .slice(0, maxTokens)
    .map((w) => w.slice(0, MAX_WORD_CHARS));
}

/**
 * Bounded Optimal String Alignment (Damerau-Levenshtein) distance with early-exit threshold.
 * Treats adjacent swapped characters (e.g. "umrella" <-> "umbrella") as 1 edit.
 */
function boundedEditDistance(a, b, maxDist = 2) {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  const dp = Array.from({ length: lenA + 1 }, () => new Array(lenB + 1).fill(0));
  for (let i = 0; i <= lenA; i++) dp[i][0] = i;
  for (let j = 0; j <= lenB; j++) dp[0][j] = j;

  for (let i = 1; i <= lenA; i++) {
    let rowMin = maxDist + 1;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === cb
      ) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }

  return dp[lenA][lenB];
}

/**
 * Scores a single query token against a list of normalized candidate words from a product/category.
 * Handles exact hits, prefixes, missing-letter prefix typos ("umbe" -> "umbrella"), and edit distance.
 */
function scoreTokenAgainstWords(token, words) {
  if (!token || !Array.isArray(words) || words.length === 0) return 0;
  const tLen = token.length;
  const maxEdits = tLen >= 6 ? 2 : tLen >= 3 ? 1 : 0;
  let best = 0;

  for (const word of words) {
    if (!word) continue;
    if (word === token) return 120;

    if (word.startsWith(token)) {
      best = Math.max(best, 100);
      continue;
    }
    if (tLen >= 3 && word.includes(token)) {
      best = Math.max(best, 85);
      continue;
    }

    // Compare token against a prefix slice of longer words (catches "umbe" -> "umbrella", "kanchi" -> "kanchipuram")
    if (tLen >= 3 && word.length > tLen) {
      const prefixSlice = word.slice(0, Math.min(word.length, tLen + 1));
      if (token[0] === word[0] || tLen >= 4) {
        const prefixDist = boundedEditDistance(token, prefixSlice, 1);
        if (prefixDist <= 1) {
          best = Math.max(best, 78 - prefixDist * 10);
          continue;
        }
      }
    }

    // Full word fuzzy edit distance (e.g. "umberla" -> "umbrella", "kurthi" -> "kurti", "saaree" -> "saree")
    if (maxEdits > 0 && Math.abs(word.length - tLen) <= maxEdits + 1) {
      // Cheap first-char guard for short 3-4 char tokens to prevent unrelated noisy matches
      if (tLen <= 4 && token[0] !== word[0] && boundedEditDistance(token.slice(0, 2), word.slice(0, 2), 1) > 1) {
        continue;
      }
      const dist = boundedEditDistance(token, word, maxEdits);
      if (dist <= maxEdits) {
        best = Math.max(best, dist === 1 ? 72 : 52);
      }
    }
  }

  return best;
}

/**
 * Loads and caches a lightweight projection of active products and categories.
 * Uses single-flight promise deduplication so concurrent bursts never slam MongoDB.
 */
async function getSearchIndex() {
  const now = Date.now();
  if (cachedIndex && now - cachedAt < INDEX_TTL_MS) {
    return cachedIndex;
  }
  if (inFlightBuild) {
    return inFlightBuild;
  }

  inFlightBuild = (async () => {
    try {
      const [rawProducts, rawCategories] = await Promise.all([
        Product.find({ isActive: true })
          .select('title slug price salePrice images category subcategory gender stock sizes colors tags views createdAt acceptCashOnDelivery')
          .populate('category', 'name slug gender')
          .populate('subcategory', 'name slug')
          .sort({ stock: -1, views: -1, createdAt: -1 })
          .limit(MAX_INDEX_PRODUCTS)
          .lean(),
        Category.find({ isActive: true })
          .select('name slug gender parent')
          .limit(500)
          .lean()
      ]);

      const products = rawProducts.map((p) => {
        const textParts = [
          p.title || '',
          p.category?.name || '',
          p.subcategory?.name || '',
          ...(Array.isArray(p.tags) ? p.tags : []),
          ...(Array.isArray(p.colors) ? p.colors : [])
        ];
        const titleWords = tokenize(p.title || '', 20);
        const allWords = Array.from(new Set(tokenize(textParts.join(' '), 50)));
        return {
          doc: p,
          titleWords,
          allWords
        };
      });

      const categories = rawCategories.map((c) => ({
        doc: c,
        words: Array.from(new Set(tokenize(c.name || '', 15)))
      }));

      cachedIndex = { products, categories };
      cachedAt = Date.now();
      return cachedIndex;
    } finally {
      inFlightBuild = null;
    }
  })();

  return inFlightBuild;
}

/**
 * Computes relevance score for a product entry across all query tokens.
 */
function scoreProductEntry(entry, queryTokens) {
  let totalScore = 0;
  let matchedTokens = 0;

  for (const token of queryTokens) {
    const titleScore = scoreTokenAgainstWords(token, entry.titleWords);
    const allScore = titleScore >= 100 ? titleScore : Math.max(titleScore, scoreTokenAgainstWords(token, entry.allWords) * 0.9);
    if (allScore > 0) {
      matchedTokens += 1;
      // Extra weight when primary match is directly in the title
      totalScore += titleScore > 0 ? allScore + 15 : allScore;
    }
  }

  if (matchedTokens === 0) return 0;
  // Multi-word queries require matching at least half of the query tokens
  if (queryTokens.length >= 2 && matchedTokens < Math.ceil(queryTokens.length / 2)) {
    return 0;
  }

  // Boost in-stock products gently
  const inStockBoost = (Number(entry.doc.stock) || 0) > 0 ? 5 : 0;
  return totalScore + matchedTokens * 20 + inStockBoost;
}

/**
 * Checks whether a cached product satisfies all active visibility and Shop filter constraints.
 */
function matchesShopFilters(p, filters) {
  const {
    hiddenDepartments = [],
    excludedCatIds = [],
    qGender = '',
    categoryId = '',
    subcategoryId = '',
    inStock = false,
    color = '',
    size = '',
    minPrice = null,
    maxPrice = null,
    tag = ''
  } = filters;

  const pGender = (p.gender || '').toLowerCase();
  if (qGender && qGender !== 'all') {
    if (pGender !== qGender && pGender !== 'unisex') return false;
  } else if (hiddenDepartments.length > 0 && hiddenDepartments.includes(pGender)) {
    return false;
  }

  const catIdStr = p.category?._id ? p.category._id.toString() : (p.category ? String(p.category) : '');
  const subIdStr = p.subcategory?._id ? p.subcategory._id.toString() : (p.subcategory ? String(p.subcategory) : '');

  if (excludedCatIds.includes(catIdStr) || (subIdStr && excludedCatIds.includes(subIdStr))) {
    return false;
  }
  if (categoryId && catIdStr !== categoryId) return false;
  if (subcategoryId && subIdStr !== subcategoryId) return false;
  if (inStock && (Number(p.stock) || 0) <= 0) return false;
  if (color && (!Array.isArray(p.colors) || !p.colors.includes(color))) return false;
  if (size && (!Array.isArray(p.sizes) || !p.sizes.includes(size))) return false;
  if (tag && (!Array.isArray(p.tags) || !p.tags.includes(tag))) return false;

  const basePrice = Number(p.price) || 0;
  if (minPrice !== null && basePrice < minPrice) return false;
  if (maxPrice !== null && basePrice > maxPrice) return false;

  return true;
}

/**
 * Performs cached typo-tolerant product & category search in memory.
 */
async function fuzzySearchCatalog({
  queryText,
  filters = {},
  sort = 'relevance',
  skip = 0,
  limit = 12,
  includeCategories = false,
  categoryLimit = 4
}) {
  const safeQuery = String(queryText || '').trim().slice(0, MAX_QUERY_CHARS);
  const queryTokens = tokenize(safeQuery, MAX_QUERY_TOKENS);
  if (queryTokens.length === 0) {
    return { products: [], categories: [], total: 0 };
  }

  const index = await getSearchIndex();
  const scoredProducts = [];

  for (const entry of index.products) {
    if (!matchesShopFilters(entry.doc, filters)) continue;
    const score = scoreProductEntry(entry, queryTokens);
    if (score > 0) {
      scoredProducts.push({ doc: entry.doc, score });
    }
  }

  // Apply explicit user sort if chosen, otherwise sort by relevance score
  scoredProducts.sort((a, b) => {
    if (sort === 'price-asc' || sort === 'price-low') {
      return (a.doc.price || 0) - (b.doc.price || 0);
    }
    if (sort === 'price-desc' || sort === 'price-high') {
      return (b.doc.price || 0) - (a.doc.price || 0);
    }
    if (sort === 'popular') {
      return (b.doc.views || 0) - (a.doc.views || 0);
    }
    if (b.score !== a.score) return b.score - a.score;
    return (b.doc.views || 0) - (a.doc.views || 0);
  });

  const total = scoredProducts.length;
  const products = scoredProducts.slice(skip, skip + limit).map((x) => x.doc);

  let categories = [];
  if (includeCategories) {
    const { hiddenDepartments = [], excludedCatIds = [] } = filters;
    const scoredCats = [];
    for (const cEntry of index.categories) {
      const c = cEntry.doc;
      const cGender = (c.gender || '').toLowerCase();
      if (hiddenDepartments.length > 0 && hiddenDepartments.includes(cGender)) continue;
      if (excludedCatIds.includes(c._id.toString())) continue;

      let catScore = 0;
      for (const token of queryTokens) {
        catScore += scoreTokenAgainstWords(token, cEntry.words);
      }
      if (catScore > 0) {
        scoredCats.push({ doc: c, score: catScore });
      }
    }
    scoredCats.sort((a, b) => b.score - a.score);
    categories = scoredCats.slice(0, categoryLimit).map((x) => x.doc);
  }

  return { products, categories, total };
}

module.exports = {
  invalidateSearchIndex,
  fuzzySearchCatalog,
  boundedEditDistance,
  scoreTokenAgainstWords,
  tokenize
};
