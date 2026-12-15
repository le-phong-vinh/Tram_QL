const express = require('express');
const cors = require('cors');
const PDFDocument = require('pdfkit');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = express();
const PORT = 3001;

// Tên máy in USB trên macOS (kiểm tra bằng lệnh: lpstat -p)
const PRINTER_NAME = 'AiYin_A70';

const FONT_REGULAR = '/System/Library/Fonts/Supplemental/Arial.ttf';
const FONT_BOLD = fs.existsSync('/System/Library/Fonts/Supplemental/Arial Bold.ttf')
  ? '/System/Library/Fonts/Supplemental/Arial Bold.ttf'
  : FONT_REGULAR;

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.use(cors());
app.use(express.json({ limit: '500kb' }));

let isPrinting = false;
let lastPrintAt = 0;
const COOLDOWN_MS = 1200;

const mm = (val) => Number(val) * 2.83465;

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function enqueuePrint(taskFn) {
  const now = Date.now();
  if (isPrinting) {
    return Promise.reject(new Error('Máy in đang xử lý lệnh trước, vui lòng đợi xong.'));
  }
  if (now - lastPrintAt < COOLDOWN_MS) {
    return Promise.reject(new Error('Thao tác quá nhanh, vui lòng đợi 1 giây rồi thử lại.'));
  }

  isPrinting = true;
  lastPrintAt = now;

  return taskFn().finally(() => {
    lastPrintAt = Date.now();
    isPrinting = false;
  });
}

function printPdfWithLp(pdfPath) {
  return new Promise((resolve, reject) => {
    execFile('lp', ['-d', PRINTER_NAME, '-o', 'fit-to-page', pdfPath], (err, stdout, stderr) => {
      fs.unlink(pdfPath, () => {});
      if (err) {
        return reject(new Error(stderr || err.message));
      }
      resolve(stdout);
    });
  });
}

// Gộp tem từng ly + tem tổng đơn vào CHUNG 1 FILE PDF duy nhất (tự động ngắt trang 50x30mm nếu nhiều món)
function buildCombinedBatchPdf({ shopName, tableName, items, total, createdAt, labelWidthMm, labelHeightMm }) {
  return new Promise((resolve, reject) => {
    const cups = [];
    for (const item of items) {
      const qty = Math.min(20, Math.max(1, Math.floor(Number(item.qty) || 1)));
      for (let i = 0; i < qty; i++) {
        cups.push(item);
        if (cups.length >= 50) break;
      }
      if (cups.length >= 50) break;
    }

    const pdfPath = path.join(os.tmpdir(), `batch-${Date.now()}.pdf`);
    const pageW = mm(labelWidthMm);
    const pageH = mm(labelHeightMm);
    const marginX = mm(2.2);
    const marginTop = mm(1.8);
    const usableW = pageW - marginX * 2;

    const doc = new PDFDocument({
      size: [pageW, pageH],
      margins: { top: marginTop, bottom: marginTop, left: marginX, right: marginX },
      autoFirstPage: false
    });

    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);

    const totalCups = cups.length;
    const timeStr =
      createdAt ||
      new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    const headerLeft = `${shopName || 'TRẠM'} • ${tableName || 'Mang về'}`;

    // 1. Các trang đầu: Tem dán từng ly
    cups.forEach((cup, index) => {
      doc.addPage({
        size: [pageW, pageH],
        margins: { top: marginTop, bottom: marginTop, left: marginX, right: marginX }
      });

      doc.font(FONT_BOLD).fontSize(6.5).text(headerLeft, marginX, marginTop, { width: usableW });
      doc.font(FONT_REGULAR).fontSize(6.5).text(`${index + 1}/${totalCups}`, marginX, marginTop, {
        width: usableW,
        align: 'right'
      });

      const titleWithSize = cup.size ? `${cup.name} (${cup.size})` : String(cup.name || '');
      doc.font(FONT_BOLD).fontSize(9).text(titleWithSize, marginX, mm(5.8), {
        width: usableW
      });

      const detailLines = [];
      if (Array.isArray(cup.toppings) && cup.toppings.length > 0) {
        detailLines.push(
          `Topping: ${cup.toppings.map((t) => `${t.name}${t.qty > 1 ? ` x${t.qty}` : ''}`).join(', ')}`
        );
      }
      if (cup.note) {
        detailLines.push(`Ghi chú: ${String(cup.note)}`);
      }

      if (detailLines.length > 0) {
        doc.font(FONT_REGULAR).fontSize(6.8).text(detailLines.join(' | '), marginX, mm(12.2), {
          width: usableW
        });
      }

      doc.font(FONT_REGULAR).fontSize(6).text(
        `${timeStr} | ${Number(cup.unitPrice || 0).toLocaleString('vi-VN')}đ`,
        marginX,
        mm(labelHeightMm - 4.5),
        { width: usableW }
      );
    });

    // 2. Các trang cuối: Tem tổng đơn (gọn trong 1 tem nếu vừa, tự tách trang 50x30mm nếu tràn)
    const contentStartY = mm(4.8);
    const totalFooterY = pageH - mm(4.2);
    const maxBodyY = totalFooterY - mm(0.8);
    const summaryPages = [];
    let currentPageBlocks = [];
    let currentY = contentStartY;

    items.forEach((item) => {
      const qty = Number(item.qty) || 1;
      const unitPrice = Number(item.unitPrice) || 0;
      const lineTotal = (unitPrice * qty).toLocaleString('vi-VN');
      const szText = item.size ? ` (${item.size})` : '';
      const topText =
        Array.isArray(item.toppings) && item.toppings.length > 0
          ? ` +${item.toppings.map((t) => t.name).join(',')}`
          : '';

      const mainLine = `${qty}x ${item.name}${szText}${topText} - ${lineTotal}đ`;
      const noteLine = item.note ? `  * ${item.note}` : '';

      doc.font(FONT_BOLD).fontSize(6.5);
      const mainH = doc.heightOfString(mainLine, { width: usableW });

      let noteH = 0;
      if (noteLine) {
        doc.font(FONT_REGULAR).fontSize(5.6);
        noteH = doc.heightOfString(noteLine, { width: usableW });
      }

      const blockH = mainH + noteH + mm(0.4);

      if (currentPageBlocks.length > 0 && currentY + blockH > maxBodyY) {
        summaryPages.push(currentPageBlocks);
        currentPageBlocks = [];
        currentY = contentStartY;
      }

      currentPageBlocks.push({ mainLine, noteLine, mainH, noteH });
      currentY += blockH;
    });

    if (currentPageBlocks.length > 0) {
      summaryPages.push(currentPageBlocks);
    }

    const totalSummaryPages = summaryPages.length;

    summaryPages.forEach((blocks, pIdx) => {
      doc.addPage({
        size: [pageW, pageH],
        margins: { top: marginTop, bottom: marginTop, left: marginX, right: marginX }
      });

      doc.font(FONT_BOLD).fontSize(6.5).text(headerLeft, marginX, marginTop, { width: usableW });
      const pageTag = totalSummaryPages > 1 ? `ĐƠN ${pIdx + 1}/${totalSummaryPages}` : `TEM ĐƠN`;
      doc.font(FONT_REGULAR).fontSize(6).text(`${pageTag} (${timeStr})`, marginX, marginTop, {
        width: usableW,
        align: 'right'
      });

      let drawY = contentStartY;
      blocks.forEach((b) => {
        doc.font(FONT_BOLD).fontSize(6.5).text(b.mainLine, marginX, drawY, { width: usableW });
        drawY += b.mainH;

        if (b.noteLine) {
          doc.font(FONT_REGULAR).fontSize(5.6).text(b.noteLine, marginX, drawY, { width: usableW });
          drawY += b.noteH;
        }
        drawY += mm(0.4);
      });

      if (pIdx === totalSummaryPages - 1) {
        doc.font(FONT_BOLD).fontSize(7.6).text(
          `TỔNG (${totalCups} ly): ${Number(total || 0).toLocaleString('vi-VN')}đ`,
          marginX,
          totalFooterY,
          { width: usableW, align: 'right' }
        );
      } else {
        doc.font(FONT_REGULAR).fontSize(6).text(
          `(Xem tiếp trang ${pIdx + 2}/${totalSummaryPages}...)`,
          marginX,
          totalFooterY,
          { width: usableW, align: 'right' }
        );
      }
    });

    doc.end();
    stream.on('finish', () => resolve({ pdfPath, totalCups, totalSummaryPages }));
    stream.on('error', reject);
  });
}

// Endpoint kiểm tra kết nối nhanh
app.get('/', (req, res) => {
  res.json({ ok: true, printer: PRINTER_NAME, status: 'Print Server TRẠM đang hoạt động' });
});

// In tem từng ly và tem tổng đơn trong 1 lệnh in duy nhất
app.post('/print-batch', async (req, res) => {
  try {
    const result = await enqueuePrint(async () => {
      const { shopName, tableName, items, total, createdAt } = req.body || {};
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('Chưa có món để in.');
      }

      const labelWidthMm = clampNumber(req.body.labelWidthMm, 25, 110, 50);
      const labelHeightMm = clampNumber(req.body.labelHeightMm, 15, 200, 30);

      const { pdfPath, totalCups, totalSummaryPages } = await buildCombinedBatchPdf({
        shopName,
        tableName,
        items,
        total,
        createdAt,
        labelWidthMm,
        labelHeightMm
      });

      await printPdfWithLp(pdfPath);

      return `Đã in liền mạch ${totalCups} tem ly và ${totalSummaryPages} tem tổng đơn.`;
    });

    res.json({ ok: true, message: result });
  } catch (err) {
    res.status(400).json({ ok: false, message: err.message || 'Lỗi in đơn.' });
  }
});

app.listen(PORT, () => {
  console.log(`Print Server chạy tại http://localhost:${PORT} (máy in: ${PRINTER_NAME})`);
});