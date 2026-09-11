// FGI 恐惧贪婪指数 - 企微 mpnews 推送脚本
// 用法: node push_fgi_wecom.js [cloudstudio_base_url]
// 海报PNG上传企微CDN(不依赖CloudStudio)；cloudstudio_url 可选，仅用于 content_source_url 跳转链接
// 使用 Node 原生 fetch/FormData，不依赖 curl（避免 Windows cmd 下反斜杠路径与 schannel 间歇性失败）
const fs = require('fs');
const path = require('path');

const CONFIG = {
  corpid: 'ww1a726d5db0e2887b',
  corpsecret: 'Hq4woIQrDiP-23-c4o-pRQIHnEwHXgG4qBYBpqDj2eQ',
  agentid: 1000124,
  totag: 123, // 恐贪指数标签
  chromePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  nodeModules: 'C:/Users/admin/.workbuddy/binaries/node/workspace/node_modules',
  defaultCover: 'C:/Users/admin/Downloads/紫蓝色几何渐变科技互联网微信公众号封面.png',
};

const OUTPUT_DIR = __dirname + '/output';
const HTML_FILE = OUTPUT_DIR + '/fear_greed_dashboard.html';

// ---- HTTP helpers (native fetch, no curl) ----
async function httpGetJson(url) {
  const res = await fetch(url, { method: 'GET' });
  return await res.json();
}
async function httpPostFile(url, filePath, fileName) {
  const form = new FormData();
  const buf = fs.readFileSync(filePath);
  form.append('media', new Blob([buf]), fileName);
  const res = await fetch(url, { method: 'POST', body: form });
  return await res.json();
}
async function httpPostJson(url, jsonBody) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: jsonBody,
  });
  return await res.json();
}

// ---- Screenshot ----
async function screenshot(htmlPath, outputPath) {
  const Module = require('module');
  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function(request, parent, isMain, options) {
    if (request === 'puppeteer-core') {
      return path.join(CONFIG.nodeModules, 'puppeteer-core', 'lib', 'puppeteer', 'puppeteer-core.js');
    }
    return originalResolve.call(this, request, parent, isMain, options);
  };
  const puppeteer = require('puppeteer-core');
  const fileUrl = 'file:///' + htmlPath.replace(/\\/g, '/');
  const browser = await puppeteer.launch({
    executablePath: CONFIG.chromePath, headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 420, height: 4000, deviceScaleFactor: 1 });
  await page.goto(fileUrl, { waitUntil: 'networkidle2', timeout: 20000 });
  await new Promise(r => setTimeout(r, 500));
  const bodyHeight = await page.evaluate(() => {
    document.body.style.margin = '0';
    document.body.style.padding = '0';
    document.body.style.width = '420px';
    return document.body.scrollHeight;
  });
  console.log('[screenshot] body height:', bodyHeight);
  await page.setViewport({ width: 420, height: bodyHeight + 20, deviceScaleFactor: 1 });
  await new Promise(r => setTimeout(r, 300));
  await page.screenshot({ path: outputPath, type: 'png', clip: { x: 0, y: 0, width: 420, height: bodyHeight } });
  await browser.close();
  const stat = fs.statSync(outputPath);
  console.log('[screenshot] saved:', outputPath, `(${(stat.size / 1024).toFixed(0)} KB)`);
  return outputPath;
}

// ---- Main ----
async function main() {
  const args = process.argv.slice(2);
  const cloudstudioUrl = args.length >= 1 ? args[0].replace(/\/+$/, '') : null;

  // Read today's FGI value from HTML for summary
  const today = new Date().toISOString().slice(0, 10);
  const dateCompact = today.replace(/-/g, '');
  const posterFile = OUTPUT_DIR + `/fgi_poster_${dateCompact}.png`;

  console.log('[push-fgi] ========== START ==========');
  console.log('[push-fgi] Date:', today);
  console.log('[push-fgi] HTML:', HTML_FILE);
  console.log('[push-fgi] CloudStudio:', cloudstudioUrl);

  // Extract FGI value from HTML
  let fgiValue = '--';
  let fgiLabel = '--';
  try {
    const html = fs.readFileSync(HTML_FILE, 'utf-8');
    const fgiMatch = html.match(/class="gauge-value">([\d.]+)</);
    const labelMatch = html.match(/class="gauge-label">([^<]+)</);
    if (fgiMatch) fgiValue = fgiMatch[1];
    if (labelMatch) fgiLabel = labelMatch[1];
  } catch (e) {
    console.warn('[push-fgi] Could not parse FGI from HTML, using defaults');
  }
  console.log('[push-fgi] FGI:', fgiValue, fgiLabel);

  // 1. Screenshot (skip if exists)
  console.log('[push-fgi] [1/5] Screenshotting...');
  if (fs.existsSync(posterFile)) {
    console.log('[push-fgi] [1/5] Poster already exists, skip screenshot');
  } else {
    await screenshot(HTML_FILE, posterFile);
  }

  // 2. Copy poster to output dir for CloudStudio
  fs.copyFileSync(posterFile, OUTPUT_DIR + `/fgi_poster_${dateCompact}.png`);
  console.log('[push-fgi] [2/5] Poster copied to output dir');

  // 3. Get token
  console.log('[push-fgi] [3/5] Getting token...');
  const tokenRes = await httpGetJson(
    `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${CONFIG.corpid}&corpsecret=${CONFIG.corpsecret}`);
  if (tokenRes.errcode !== 0) throw new Error(`Token failed: ${tokenRes.errmsg}`);
  const token = tokenRes.access_token;
  console.log('[push-fgi] [3/5] Token OK');

  // 3b. Upload poster to WeChat CDN (uploadimg) -> URL for mpnews content
  //     (same approach as push-wecom.js: CDN URLs always render in WeChat Work)
  console.log('[push-fgi] [3b/5] Uploading poster to WeChat CDN (uploadimg)...');
  const posterImgRes = await httpPostFile(
    `https://qyapi.weixin.qq.com/cgi-bin/media/uploadimg?access_token=${token}`,
    posterFile, `fgi_poster_${dateCompact}.png`);
  if (!posterImgRes.url) throw new Error(`Poster uploadimg failed: ${JSON.stringify(posterImgRes)}`);
  const posterImgUrl = posterImgRes.url;
  console.log('[push-fgi] [3b/5] Poster CDN URL:', posterImgUrl);

  // 4. Upload cover image (native fetch reads via fs buffer, so CJK path is fine directly)
  console.log('[push-fgi] [4/5] Uploading cover...');
  const coverRes = await httpPostFile(
    `https://qyapi.weixin.qq.com/cgi-bin/media/upload?access_token=${token}&type=image`,
    CONFIG.defaultCover, 'cover.png');
  if (coverRes.errcode !== 0) throw new Error(`Cover upload failed: ${coverRes.errmsg}`);
  const thumbMediaId = coverRes.media_id;
  console.log('[push-fgi] [4/5] Cover OK:', thumbMediaId);

  // 5. Send mpnews
  console.log('[push-fgi] [5/5] Sending mpnews...');
  const htmlCloudUrl = cloudstudioUrl ? `${cloudstudioUrl}/fear_greed_dashboard.html` : '';
  const contentSourceUrl = cloudstudioUrl ? htmlCloudUrl : '';

  const mpnewsBody = {
    totag: CONFIG.totag,
    msgtype: 'mpnews',
    agentid: CONFIG.agentid,
    mpnews: {
      articles: [{
        title: `A股恐惧贪婪指数 · ${today}`,
        thumb_media_id: thumbMediaId,
        author: '西部证券慧投',
        ...(contentSourceUrl ? { content_source_url: contentSourceUrl } : {}),
        digest: `FGI = ${fgiValue} (${fgiLabel}) | A股市场情绪一览`,
        content: [
          `<div style="text-align:center;padding:20px 10px;">`,
          `<p style="font-size:20px;font-weight:bold;color:#c0392b;">A股恐惧贪婪指数 · ${today}</p>`,
          `<p style="font-size:14px;color:#666;">FGI = <b style="color:#c0392b;">${fgiValue}</b>（${fgiLabel}）</p>`,
          `<div style="margin:12px 0;">`,
          `<img src="${posterImgUrl}" style="width:100%;max-width:420px;display:block;margin:0 auto;" alt="恐惧贪婪指数"/>`,
          `</div>`,
          `<hr style="border:none;border-top:1px solid #e8e6ff;margin:12px 0;"/>`,
          `<p style="font-size:12px;color:#999;text-align:center;">基于Wind数据 · 5大市场情绪指标 · 等权平均</p>`,
          `<p style="font-size:12px;color:#999;text-align:center;">指标包括：成交量 / ERP / 股价强度 / 避险需求 / 融资买入占比</p>`,
          `<p style="font-size:12px;color:#c0392b;text-align:center;"><em>⚠️ 风险提示：本指数仅供参考，不构成投资建议</em></p>`,
          `</div>`,
        ].join(''),
      }]
    },
    safe: 0,
  };

  const sendRes = await httpPostJson(
    `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${token}`,
    JSON.stringify(mpnewsBody));

  if (sendRes.errcode !== 0) throw new Error(`mpnews send failed: ${sendRes.errmsg} (code=${sendRes.errcode})`);
  console.log('[push-fgi] [5/5] mpnews SENT OK! errcode=0');
  console.log('[push-fgi] ========== DONE ==========');
}

main().catch(e => { console.error('[push-fgi] ERROR:', e.message); process.exit(1); });
