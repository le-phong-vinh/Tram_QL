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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function buildCupLabelsPdf({ shopName, tableName, items, createdAt, labelWidthMm, labelHeightMm }) {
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

    const pdfPath = path.join(os.tmpdir(), `labels-${Date.now()}.pdf`);
    const doc = new PDFDocument({
      size: [mm(labelWidthMm), mm(labelHeightMm)],
      margins: { top: mm(1.8), bottom: mm(1.8), left: mm(2.2), right: mm(2.2) },
      autoFirstPage: false
    });

    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);

    const usableW = mm(labelWidthMm - 4.4);
    const totalCups = cups.length;

    cups.forEach((cup, index) => {
      doc.addPage({
        size: [mm(labelWidthMm), mm(labelHeightMm)],
        margins: { top: mm(1.8), bottom: mm(1.8), left: mm(2.2), right: mm(2.2) }
      });

      doc.font(FONT_BOLD).fontSize(6.5).text(
        `${shopName || 'TRẠM'} • ${tableName || 'Mang về'}`,
        mm(2.2),
        mm(1.8),
        { width: usableW }
      );

      doc.font(FONT_REGULAR).fontSize(6.5).text(
        `${index + 1}/${totalCups}`,
        mm(2.2),
        mm(1.8),
        { width: usableW, align: 'right' }
      );

      const titleWithSize = cup.size ? `${cup.name} (${cup.size})` : String(cup.name || '');
      doc.font(FONT_BOLD).fontSize(9).text(titleWithSize, mm(2.2), mm(5.8), {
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
        doc.font(FONT_REGULAR).fontSize(6.8).text(detailLines.join(' | '), mm(2.2), mm(12.2), {
          width: usableW
        });
      }

      doc.font(FONT_REGULAR).fontSize(6).text(
        `${createdAt || new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })} | ${Number(cup.unitPrice || 0).toLocaleString('vi-VN')}đ`,
        mm(2.2),
        mm(labelHeightMm - 4.5),
        { width: usableW }
      );
    });

    doc.end();
    stream.on('finish', () => resolve({ pdfPath, totalCups }));
    stream.on('error', reject);
  });
}

function buildSummaryLabelPdf({ shopName, tableName, items, total, createdAt, labelWidthMm }) {
  return new Promise((resolve, reject) => {
    const labelHeightMm = clampNumber(Math.max(30, 18 + items.length * 6.5), 25, 250, 30);
    const pdfPath = path.join(os.tmpdir(), `summary-${Date.now()}.pdf`);

    const doc = new PDFDocument({
      size: [mm(labelWidthMm), mm(labelHeightMm)],
      margins: { top: mm(1.8), bottom: mm(1.8), left: mm(2.2), right: mm(2.2) }
    });

    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);

    const usableW = mm(labelWidthMm - 4.4);
    const timeStr =
      createdAt ||
      new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });

    doc.font(FONT_BOLD).fontSize(7).text(
      `${shopName || 'TRẠM'} • ${tableName || 'Mang về'}`,
      { width: usableW }
    );
    doc.font(FONT_REGULAR).fontSize(6).text(`TEM ĐƠN (${timeStr})`, {
      width: usableW,
      align: 'right'
    });
    doc.moveDown(0.2);

    items.forEach((item) => {
      const qty = Number(item.qty) || 1;
      const unitPrice = Number(item.unitPrice) || 0;
      const lineTotal = (unitPrice * qty).toLocaleString('vi-VN');
      const szText = item.size ? ` (${item.size})` : '';
      const topText =
        Array.isArray(item.toppings) && item.toppings.length > 0
          ? ` +${item.toppings.map((t) => t.name).join(',')}`
          : '';

      doc.font(FONT_BOLD).fontSize(6.8).text(
        `${qty}x ${item.name}${szText}${topText} - ${lineTotal}đ`,
        { width: usableW }
      );
      if (item.note) {
        doc.font(FONT_REGULAR).fontSize(6).text(`  * ${item.note}`, {
          width: usableW
        });
      }
    });

    doc.moveDown(0.25);
    doc.font(FONT_BOLD).fontSize(8).text(
      `TỔNG: ${Number(total || 0).toLocaleString('vi-VN')}đ`,
      { width: usableW, align: 'right' }
    );

    doc.end();
    stream.on('finish', () => resolve({ pdfPath }));
    stream.on('error', reject);
  });
}

// In tem từng ly trước, sau đó in 1 tem tổng đơn cuối cùng
app.post('/print-batch', async (req, res) => {
  try {
    const result = await enqueuePrint(async () => {
      const { shopName, tableName, items, total, createdAt } = req.body || {};
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('Chưa có món để in.');
      }

      const labelWidthMm = clampNumber(req.body.labelWidthMm, 25, 110, 50);
      const labelHeightMm = clampNumber(req.body.labelHeightMm, 15, 200, 30);

      // 1. In tem dán từng ly trước
      const { pdfPath: labelsPdf, totalCups } = await buildCupLabelsPdf({
        shopName,
        tableName,
        items,
        createdAt,
        labelWidthMm,
        labelHeightMm
      });
      await printPdfWithLp(labelsPdf);

      await sleep(300);

      // 2. In 1 tem tổng đơn cuối cùng
      const { pdfPath: summaryPdf } = await buildSummaryLabelPdf({
        shopName,
        tableName,
        items,
        total,
        createdAt,
        labelWidthMm
      });
      await printPdfWithLp(summaryPdf);

      return `Đã in ${totalCups} tem ly và 1 tem tổng đơn cuối cùng.`;
    });

    res.json({ ok: true, message: result });
  } catch (err) {
    res.status(400).json({ ok: false, message: err.message || 'Lỗi in đơn.' });
  }
});

app.listen(PORT, () => {
  console.log(`Print Server chạy tại http://localhost:${PORT} (máy in: ${PRINTER_NAME})`);
});