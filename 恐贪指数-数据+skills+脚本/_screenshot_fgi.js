// FGI HTML → PNG screenshot (420px mobile width)
// Usage: node _screenshot_fgi.js
// Output: output/fgi_poster_YYYYMMDD.png

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const CONFIG = {
  chromePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  nodeModules: 'C:/Users/admin/.workbuddy/binaries/node/workspace/node_modules',
};

const OUTPUT_DIR = path.join(__dirname, 'output');
const HTML_FILE = path.join(OUTPUT_DIR, 'fear_greed_dashboard.html');
const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const PNG_FILE = path.join(OUTPUT_DIR, `fgi_poster_${today}.png`);

async function screenshot() {
  if (fs.existsSync(PNG_FILE)) {
    console.log('[screenshot] Poster already exists, skipping:', PNG_FILE);
    return;
  }

  // Resolve puppeteer-core from node_modules
  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function(request, parent, isMain, options) {
    if (request === 'puppeteer-core') {
      return path.join(CONFIG.nodeModules, 'puppeteer-core', 'lib', 'puppeteer', 'puppeteer-core.js');
    }
    return originalResolve.call(this, request, parent, isMain, options);
  };

  const puppeteer = require('puppeteer-core');
  const fileUrl = 'file:///' + HTML_FILE.replace(/\\/g, '/');

  console.log('[screenshot] Launching browser...');
  const browser = await puppeteer.launch({
    executablePath: CONFIG.chromePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 420, height: 4000, deviceScaleFactor: 1 });
  await page.goto(fileUrl, { waitUntil: 'load', timeout: 120000 });
  await new Promise(r => setTimeout(r, 5000));

  const bodyHeight = await page.evaluate(() => {
    document.body.style.margin = '0';
    document.body.style.padding = '0';
    document.body.style.width = '420px';
    return document.body.scrollHeight;
  });
  console.log('[screenshot] body height:', bodyHeight);

  await page.setViewport({ width: 420, height: bodyHeight + 20, deviceScaleFactor: 1 });
  await new Promise(r => setTimeout(r, 300));

  await page.screenshot({
    path: PNG_FILE,
    type: 'png',
    clip: { x: 0, y: 0, width: 420, height: bodyHeight }
  });

  await browser.close();
  const stat = fs.statSync(PNG_FILE);
  console.log('[screenshot] Saved:', PNG_FILE, `(${(stat.size / 1024).toFixed(0)} KB)`);
}

screenshot().catch(e => { console.error('[screenshot] ERROR:', e.message); process.exit(1); });
