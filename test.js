const { chromium } = require('playwright');
const { google } = require('googleapis');

const SPREADSHEET_ID = '1hUtPgK-tCE0GOUmjkfjrVBlGVylxKNddVeK1_5xarDY';
const SHEET_NAME = 'Sheet1';

// ==== CONFIG (bench comes from GitHub; falls back to Amravati locally) ====
const BENCH = {
  value: process.env.BENCH_VALUE || 'amravati',
  label: process.env.BENCH_LABEL || 'Amravati'
};
const DATE_WINDOW_DAYS = 29;  // NCLT rejects ranges over 30 days
const DISPOSED_ONLY = true;
// =========================================================================

const DELAY_BETWEEN_CASES_MS = 2500;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function cleanText(s) {
  if (!s) return s;
  return s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).trim();
}

function getDateRange() {
  const fmt = d => String(d.getDate()).padStart(2, '0') + '/' +
                   String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
  const today = new Date();
  const past = new Date();
  past.setDate(today.getDate() - DATE_WINDOW_DAYS);
  return { fromDate: fmt(past), toDate: fmt(today) };
}

// Parse a DD-MM-YYYY or DD/MM/YYYY date string into a comparable number (YYYYMMDD), or null.
function dateKey(s) {
  if (!s) return null;
  const m = String(s).trim().match(/(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/);
  if (!m) return null;
  const dd = m[1].padStart(2, '0');
  const mm = m[2].padStart(2, '0');
  const yyyy = m[3];
  return Number(`${yyyy}${mm}${dd}`);
}

async function waitForResults(page, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await page.evaluate(() => {
      const tables = Array.from(document.querySelectorAll('table'));
      for (const t of tables) {
        const head = (t.querySelector('thead')?.innerText || t.innerText || '').toLowerCase();
        if (head.includes('filing no') && head.includes('case no')) {
          const bodyRows = t.querySelectorAll('tbody tr');
          if (bodyRows.length > 0) return true;
        }
      }
      return false;
    }).catch(() => false);
    if (found) return true;
    await page.waitForTimeout(1000);
  }
  return false;
}

async function runSearch(page, benchValue, fromDate, toDate) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    console.log(`  Search attempt ${attempt}...`);
    await page.goto('https://nclt.gov.in/order-date-wise', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#bench', { timeout: 60000 });
    await page.waitForTimeout(2500);

    await page.selectOption('#bench', benchValue);
    await page.waitForTimeout(800);

    await page.evaluate(({ fromDate, toDate }) => {
      const setVal = (id, val) => {
        const el = document.getElementById(id);
        el.removeAttribute('readonly');
        el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      };
      setVal('fromdate', fromDate);
      setVal('todate', toDate);
    }, { fromDate, toDate });
    await page.waitForTimeout(1000);

    // NCLT now shows a MATH captcha (e.g. "1 + 6") and the answer field is type=number.
    // Read the expression, compute the answer, and type the number.
    let captchaExpr = '';
    let captchaAnswer = null;
    for (let i = 0; i < 20; i++) {
      const raw = await page.locator('#mainCaptcha').textContent();
      captchaExpr = (raw || '').replace(/\s/g, '');
      // Need something like  number  operator  number
      const m = captchaExpr.match(/^(\d+)\s*([+\-xX*])\s*(\d+)$/);
      if (m) {
        const a = Number(m[1]), b = Number(m[3]);
        const op = m[2];
        if (op === '+') captchaAnswer = a + b;
        else if (op === '-') captchaAnswer = a - b;
        else captchaAnswer = a * b;   // x, X or *
        break;
      }
      await page.waitForTimeout(500);
    }
    console.log(`    CAPTCHA question="${captchaExpr}" answer=${captchaAnswer}`);

    if (captchaAnswer === null || Number.isNaN(captchaAnswer)) {
      console.log('    Could not read/compute captcha, retrying...');
      continue;
    }

    // Clear then type the numeric answer (type=number rejects non-digits like "+")
    await page.fill('#txtInput', '');
    await page.fill('#txtInput', String(captchaAnswer));
    await page.click('button[type="submit"]:has-text("Search")', { noWaitAfter: true });

    const gotResults = await waitForResults(page, 40000);
    if (gotResults) {
      console.log('    Results table appeared.');
      return true;
    }

    const pageInfo = await page.evaluate(() => {
      const t = (document.body.innerText || '').toLowerCase();
      return {
        noRecords: t.includes('no record') || t.includes('no data') || t.includes('not found'),
      };
    }).catch(() => ({ noRecords: false }));

    if (pageInfo.noRecords) {
      console.log('    Site reports no records for this bench/date range.');
      return 'norecords';
    }
    console.log('    No results yet, retrying...');
    await page.waitForTimeout(3000);
  }
  console.log('  All search attempts failed.');
  return false;
}

async function scrapeCurrentPageRows(page) {
  return page.evaluate(() => {
    const tables = Array.from(document.querySelectorAll('table'));
    let target = null;
    for (const t of tables) {
      const head = (t.querySelector('thead')?.innerText || t.innerText || '').toLowerCase();
      if (head.includes('filing no') && head.includes('case no')) { target = t; break; }
    }
    if (!target) return [];

    // Work out each column's position from the header row, so a column shift
    // can't make us read the wrong cell.
    const headerCells = Array.from(
      (target.querySelector('thead tr') || target.querySelector('tr')).querySelectorAll('th, td')
    ).map(h => (h.textContent || '').toLowerCase().replace(/\s+/g, ' ').trim());
    const colOf = (...names) => {
      for (let i = 0; i < headerCells.length; i++) {
        if (names.some(n => headerCells[i].includes(n))) return i;
      }
      return -1;
    };
    const iFiling  = colOf('filing');
    const iCase    = colOf('case no');
    const iParties = colOf('petitioner', 'parties', 'respondent');
    const iDate    = colOf('order date', 'listing date', 'date');
    const iStatus  = colOf('status');
    const iPdf     = colOf('pdf', 'judgement', 'judgment');

    const rows = Array.from(target.querySelectorAll('tbody tr'));
    return rows.map((row, idx) => {
      const cells = row.querySelectorAll('td');
      const get = i => (i >= 0 && cells[i]) ? cells[i].textContent.trim() : '';
      // PDF link, if the PDF column holds one
      let pdfUrl = null;
      if (iPdf >= 0 && cells[iPdf]) {
        const a = cells[iPdf].querySelector('a');
        if (a) pdfUrl = new URL(a.getAttribute('href'), location.href).href;
      }
      return {
        rowIndex:    idx,
        filingNo:    get(iFiling),
        caseNo:      get(iCase),
        parties:     get(iParties),
        listingDate: get(iDate),
        status:      get(iStatus),
        rowPdfUrl:   pdfUrl,
      };
    });
  });
}

async function readOrderFromTab(tab) {
  const bodyText = await tab.locator('body').innerText().catch(() => '');
  if (bodyText.includes('Unauthorized access') || bodyText.includes('session expired')) {
    return { blocked: true };
  }
  const toggle = tab.locator('button:has-text("Listing History (Orders)")');
  if (await toggle.count()) { await toggle.first().click().catch(() => {}); await tab.waitForTimeout(700); }
  return tab.evaluate(() => {
    const panel = document.querySelector('#collapseTwo');
    const r = panel?.querySelector('table tbody tr');
    if (!r) return { dateOfListing: null, pdfUrl: null };
    const cells = r.querySelectorAll('td');
    const link = r.querySelector('a');
    return {
      dateOfListing: cells[1]?.textContent.trim() || null,
      pdfUrl: link ? new URL(link.getAttribute('href'), location.href).href : null,
    };
  });
}

async function getSheetsClient() {
  const auth = new google.auth.GoogleAuth({
    credentials: process.env.GOOGLE_CREDENTIALS
      ? JSON.parse(process.env.GOOGLE_CREDENTIALS)
      : undefined,
    keyFile: process.env.GOOGLE_CREDENTIALS ? undefined : 'credentials.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

const HEADERS = ['Bench', 'Filing No', 'Case No', 'Parties', 'Status',
                 'Listing Date', 'Latest Order Date', 'PDF Link', 'Last Checked'];

async function readExisting(sheets) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A1:I100000`,
  });
  const rows = res.data.values || [];
  if (rows.length === 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A1`,
      valueInputOption: 'RAW', requestBody: { values: [HEADERS] },
    });
    return new Map();
  }
  const map = new Map();
  // Store BOTH the listing date (col F = index 5) and the latest order date (col G = index 6)
  rows.slice(1).forEach((r, i) => {
    if (r[1]) map.set(r[1], {
      rowNumber: i + 2,
      listingDate: r[5] || '',
      orderDate: r[6] || '',
    });
  });
  return map;
}

async function appendCase(sheets, existingMap, benchLabel, c) {
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const row = [benchLabel, c.filingNo, c.caseNo, c.parties, c.status,
               c.listingDate || '', c.latestOrderDate || '', c.latestOrderPdf || '', now];
  await sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A1`,
    valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  });
  existingMap.set(c.filingNo, {
    rowNumber: -1,
    listingDate: c.listingDate || '',
    orderDate: c.latestOrderDate || '',
  });
}

async function updateCase(sheets, rowNumber, benchLabel, c) {
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const row = [benchLabel, c.filingNo, c.caseNo, c.parties, c.status,
               c.listingDate || '', c.latestOrderDate || '', c.latestOrderPdf || '', now];
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNumber}:I${rowNumber}`,
    valueInputOption: 'RAW', requestBody: { values: [row] },
  });
}

function isDisposed(statusText) {
  return (statusText || '').toLowerCase().includes('disposed');
}

// ---- MAIN ----
(async () => {
  const { fromDate, toDate } = getDateRange();
  const windowStartKey = dateKey(fromDate); // earliest date in the current window
  console.log(`Bench: ${BENCH.label} | ${fromDate} -> ${toDate} (${DATE_WINDOW_DAYS} days) | Disposed only: ${DISPOSED_ONLY}`);
  const startTime = Date.now();

  const sheets = await getSheetsClient();
  const existingMap = await readExisting(sheets);

  const browser = await chromium.launch({ headless: true });
  const context = browser.contexts()[0] || await browser.newContext();
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(90000);

  console.log('Searching...');
  const searchOk = await runSearch(page, BENCH.value, fromDate, toDate);

  if (!searchOk || searchOk === 'norecords') {
    console.log('No cases found for this bench/date range (after retries).');
    await browser.close();
    return;
  }

  let counts = { new: 0, updated: 0, skipped: 0, failed: 0 };
  let pageNum = 1;

  while (true) {
    await waitForResults(page, 30000);
    let rows = await scrapeCurrentPageRows(page);
    if (DISPOSED_ONLY) rows = rows.filter(r => isDisposed(r.status));

    console.log(`\n--- Page ${pageNum}: ${rows.length} cases to consider ---`);

    for (const c of rows) {
      c.parties = cleanText(c.parties);
      const existing = existingMap.get(c.filingNo);

      // --- NEW SKIP RULE (safe) ---
      // Skip ONLY if the case is already stored AND its results-row listing date
      // is OLDER than the start of the current window (i.e. it cannot have a new
      // order inside the window). Any case whose listing date falls within the
      // window is re-opened and re-checked, so fresh orders are never missed.
      if (existing) {
        const rowKey = dateKey(c.listingDate);
        if (rowKey !== null && windowStartKey !== null && rowKey < windowStartKey) {
          counts.skipped++;
          continue;
        }
        // If the stored listing date already equals this row's listing date AND
        // we've already recorded an order on/after it, skip to save time.
        if (existing.listingDate && c.listingDate &&
            existing.listingDate.trim() === c.listingDate.trim() &&
            dateKey(existing.orderDate) !== null &&
            dateKey(existing.listingDate) !== null &&
            dateKey(existing.orderDate) >= dateKey(existing.listingDate)) {
          counts.skipped++;
          continue;
        }
      }

      const linkLocator = page.locator('table:has(th:has-text("Filing No")) tbody tr a').nth(c.rowIndex);
      try {
        const [tab] = await Promise.all([
          context.waitForEvent('page'),
          linkLocator.click(),
        ]);
        await tab.waitForLoadState('domcontentloaded');
        await tab.waitForTimeout(1200);
        const order = await readOrderFromTab(tab);
        await tab.close();

        if (order.blocked) {
          counts.failed++;
          console.log(`  ${c.caseNo} -> BLOCKED (session)`);
        } else {
          c.latestOrderDate = order.dateOfListing;
          c.latestOrderPdf  = order.pdfUrl;
          if (!existing) {
            await appendCase(sheets, existingMap, BENCH.label, c);
            counts.new++;
            console.log(`  ${c.caseNo} -> ${c.latestOrderDate || 'no order'} (new)`);
          } else {
            // Only count/write as updated if the order date actually changed
            const newKey = dateKey(c.latestOrderDate);
            const oldKey = dateKey(existing.orderDate);
            await updateCase(sheets, existing.rowNumber, BENCH.label, c);
            existing.listingDate = c.listingDate || '';
            existing.orderDate = c.latestOrderDate || '';
            if (newKey !== oldKey) {
              counts.updated++;
              console.log(`  ${c.caseNo} -> ${c.latestOrderDate || 'no order'} (UPDATED from ${existing.orderDate})`);
            } else {
              counts.skipped++;
              console.log(`  ${c.caseNo} -> ${c.latestOrderDate || 'no order'} (rechecked, unchanged)`);
            }
          }
        }
      } catch (err) {
        counts.failed++;
        console.log(`  ${c.caseNo} -> FAILED: ${err.message.split('\n')[0]}`);
      }
      await sleep(DELAY_BETWEEN_CASES_MS);
    }

    const nextLink = page.locator('a:has-text("Next")');
    if (!(await nextLink.count())) break;
    try {
      await nextLink.first().click();
      await page.waitForTimeout(1500);
      await waitForResults(page, 30000);
    } catch { break; }
    pageNum++;
    if (pageNum > 500) { console.log('Page cap hit.'); break; }
  }

  await browser.close();
  console.log(`\nDone. New: ${counts.new}, Updated: ${counts.updated}, Skipped: ${counts.skipped}, Failed: ${counts.failed}`);
  const mins = ((Date.now() - startTime) / 60000).toFixed(1);
  console.log(`Total time: ${mins} minutes.`);
})();