const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://www.plixlife.com';

// Menus to scrape (top-level nav labels, matched case-insensitively)
const MENUS_TO_SCRAPE = [
  'Shop By Category',
  'Shop By Concern',
  'Shop By Plant',
];

// ─── Shared helpers ──────────────────────────────────────────────────────────

async function autoScroll(page) {
  await page.evaluate(async () => {
    await new Promise(resolve => {
      let scrolled = 0;
      const distance = 600;
      const timer = setInterval(() => {
        window.scrollBy(0, distance);
        scrolled += distance;
        if (scrolled >= document.body.scrollHeight) {
          clearInterval(timer);
          resolve();
        }
      }, 150);
    });
  });
  await page.waitForTimeout(1500);
}

async function extractProducts(page) {
  return page.evaluate((baseUrl) => {
    const cards = document.querySelectorAll('.productCardContainer');
    return Array.from(cards).map(card => {
      const name = card.querySelector('p.productCard__name')?.textContent?.trim() ?? null;

      const href = card.querySelector('a[href*="/product/"]')?.getAttribute('href');
      const url = href
        ? (href.startsWith('http') ? href : `${baseUrl}${href}`)
        : null;

      const originalPrice = card.querySelector('.iDuFtX span')?.textContent?.trim() ?? null;
      const currentPrice  = card.querySelector('.bLfLII span')?.textContent?.trim() ?? null;

      let discount = null;
      if (originalPrice && currentPrice) {
        const orig = parseFloat(originalPrice.replace(/[₹,]/g, ''));
        const curr = parseFloat(currentPrice.replace(/[₹,]/g, ''));
        if (orig > curr) discount = `-${Math.round((1 - curr / orig) * 100)}%`;
      }

      const rating = card.querySelector('.rating')?.textContent?.replace(/[^\d.]/g, '').trim() ?? null;

      return { name, currentPrice, originalPrice, discount, rating, url };
    }).filter(p => p.name);
  }, BASE_URL);
}

// ─── Homepage scraper ────────────────────────────────────────────────────────

async function scrapeHomepage(browser) {
  const page = await browser.newPage();
  await page.route('**/*.{png,jpg,jpeg,gif,webp,svg,woff,woff2,ttf}', r => r.abort());

  console.log('  Navigating to homepage...');
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('.productCardContainer', { timeout: 15000 });
  await autoScroll(page);

  const products = await extractProducts(page);
  await page.close();
  return products;
}

// ─── Menu links extractor ─────────────────────────────────────────────────────
// Returns { [menuName]: [{label, url}, ...] } for all requested menus in one page load.

async function getMenuLinks(browser, menuNames) {
  const page = await browser.newPage();
  await page.route('**/*.{png,jpg,jpeg,gif,webp,svg,woff,woff2,ttf}', r => r.abort());

  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(2000);

  const result = await page.evaluate(({ baseUrl, menuNames }) => {
    const menuItems = Array.from(document.querySelectorAll('.plixlife-main-menu__item'));
    const out = {};

    for (const menuName of menuNames) {
      const menuEl = menuItems.find(el =>
        new RegExp(menuName.replace(/\s+/g, '\\s+'), 'i').test(el.textContent)
      );
      if (!menuEl) { out[menuName] = []; continue; }

      const seen = new Set();
      out[menuName] = Array.from(menuEl.querySelectorAll('a[href*="/collection/"]'))
        .map(a => {
          const href = a.getAttribute('href');
          const url = href.startsWith('http') ? href : `${baseUrl}${href}`;
          // Strip emojis and extra whitespace from label
          const label = a.textContent.trim()
            .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
            .trim();
          return { label, url };
        })
        .filter(({ label, url }) => {
          if (!label || seen.has(url)) return false;
          seen.add(url);
          return true;
        });
    }
    return out;
  }, { baseUrl: BASE_URL, menuNames });

  await page.close();
  return result;
}

// ─── Category page scraper ───────────────────────────────────────────────────

async function scrapeCategory(browser, menu, label, url) {
  const page = await browser.newPage();
  await page.route('**/*.{png,jpg,jpeg,gif,webp,svg,woff,woff2,ttf}', r => r.abort());

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('.productCardContainer', { timeout: 12000 });
    await autoScroll(page);

    const products = await extractProducts(page);
    return products.map(p => ({ ...p, menu, category: label }));
  } catch (err) {
    console.log(`    Warning: failed to scrape "${label}" — ${err.message}`);
    return [];
  } finally {
    await page.close();
  }
}

// ─── Deduplication ───────────────────────────────────────────────────────────
// Groups by product URL (falling back to name), merges category/menu tags.

function dedup(products) {
  const map = new Map();

  for (const p of products) {
    const key = p.url || p.name;
    if (!key) continue;

    if (!map.has(key)) {
      map.set(key, { ...p, categories: [`${p.menu} › ${p.category}`] });
    } else {
      const entry = map.get(key);
      const tag = `${p.menu} › ${p.category}`;
      if (!entry.categories.includes(tag)) entry.categories.push(tag);
    }
  }

  return Array.from(map.values()).map(({ menu, category, categories, ...rest }) => ({
    ...rest,
    categories: categories.join(' | '),
  }));
}

// ─── CSV helpers ─────────────────────────────────────────────────────────────

function esc(v) { return `"${(v || '').replace(/"/g, '""')}"`; }

function toCSV(rows, columns) {
  const header = columns.join(',');
  const lines = rows.map(p => columns.map(col => esc(p[col])).join(','));
  return [header, ...lines].join('\n');
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const browser = await chromium.launch({ headless: true });

  // ── 1. Homepage ──
  console.log('\n[1/4] Scraping homepage products...');
  const homepageProducts = await scrapeHomepage(browser);
  console.log(`  Found ${homepageProducts.length} products on homepage.`);
  fs.writeFileSync(
    path.join(__dirname, 'products.csv'),
    toCSV(homepageProducts, ['name', 'currentPrice', 'originalPrice', 'discount', 'rating', 'url']),
    'utf8'
  );
  console.log('  Saved → products.csv');

  // ── 2. Discover menu links ──
  console.log(`\n[2/4] Discovering links for: ${MENUS_TO_SCRAPE.join(', ')}...`);
  const menuLinks = await getMenuLinks(browser, MENUS_TO_SCRAPE);

  for (const [menu, links] of Object.entries(menuLinks)) {
    console.log(`  "${menu}" → ${links.length} categories`);
    links.forEach(l => console.log(`    • ${l.label}  →  ${l.url}`));
  }

  // ── 3. Scrape all category pages ──
  const totalCategories = Object.values(menuLinks).reduce((n, v) => n + v.length, 0);
  console.log(`\n[3/4] Scraping ${totalCategories} category pages...`);

  const allProducts = [];
  const summary = [];

  for (const [menu, links] of Object.entries(menuLinks)) {
    console.log(`\n  ── ${menu} ──`);
    for (const { label, url } of links) {
      process.stdout.write(`    Scraping "${label}"... `);
      const products = await scrapeCategory(browser, menu, label, url);
      console.log(`${products.length} products`);
      allProducts.push(...products);
      summary.push({ menu, category: label, products: products.length });
    }
  }

  await browser.close();

  // ── 4. Dedup and save ──
  console.log('\n[4/4] Deduplicating...');
  const dedupedProducts = dedup(allProducts);

  const rawPath   = path.join(__dirname, 'products_by_category.csv');
  const dedupPath = path.join(__dirname, 'products_deduped.csv');

  fs.writeFileSync(
    rawPath,
    toCSV(allProducts, ['menu', 'category', 'name', 'currentPrice', 'originalPrice', 'discount', 'rating', 'url']),
    'utf8'
  );
  fs.writeFileSync(
    dedupPath,
    toCSV(dedupedProducts, ['name', 'currentPrice', 'originalPrice', 'discount', 'rating', 'categories', 'url']),
    'utf8'
  );

  console.log('\n── Per-category summary ────────────────────────────────────────');
  console.table(summary);
  console.log(`\nRaw rows  : ${allProducts.length} (across ${totalCategories} categories)`);
  console.log(`Deduped   : ${dedupedProducts.length} unique products`);
  console.log(`Saved → products_by_category.csv  (raw, with duplicates)`);
  console.log(`Saved → products_deduped.csv      (unique products, categories merged)`);
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
