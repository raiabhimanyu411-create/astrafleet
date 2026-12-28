// Draws the monthly maintenance report as an A4 PDF.
const PDFDocument = require("pdfkit");
const { ukDisplayDate } = require("./maintenanceDates");

const INK = "#1F2328";
const SOFT = "#59636E";
const LINE = "#D0D5DC";
const HEAD = "#F1F3F6";
const RED = "#C62828";
const GREEN = "#1A7F37";
const MARGIN = 42;
const MAX_ROWS = 40; // per table; the rest is counted in one line, so a big fleet still gives a readable report

const GBP = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const MONTH = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
// The built-in PDF font has Western letters only; anything else would print as a wrong sign.
const clean = (value) => String(value ?? "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/\s+/g, " ").replace(/[^\x20-\x7E\xA0-\xFF€]/g, "?");
const percent = (part, whole) => (whole ? `${Math.floor((part / whole) * 100)}%` : "-");

function monthlyReportPdf(data) {
  const doc = new PDFDocument({ size: "A4", margin: MARGIN, bufferPages: true, info: { Title: `Maintenance report ${data.month}` } });
  const chunks = [];
  const finished = new Promise((resolve, reject) => {
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN - 20;
  const room = (height) => { if (doc.y + height > bottom()) doc.addPage(); };
  const text = (value, { size = 10, color = INK, bold = false, gap = 4 } = {}) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size).fillColor(color);
    room(doc.heightOfString(clean(value), { width }));
    doc.text(clean(value), MARGIN, doc.y, { width });
    doc.y += gap;
  };
  const heading = (value) => { room(70); doc.y += 12; text(value, { size: 13, bold: true, gap: 6 }); };

  function table(columns, rows, empty) {
    if (!rows.length) { text(empty, { color: SOFT }); return; }
    const total = columns.reduce((sum, column) => sum + column.w, 0);
    const widths = columns.map((column) => (column.w / total) * width);
    const line = (cells, { head = false } = {}) => {
      doc.font(head ? "Helvetica-Bold" : "Helvetica").fontSize(9);
      const height = Math.max(...cells.map((cell, index) => doc.heightOfString(clean(cell), { width: widths[index] - 10 }))) + 8;
      if (doc.y + height > bottom()) { doc.addPage(); if (!head) line(columns.map((column) => column.t), { head: true }); }
      const y = doc.y;
      if (head) doc.rect(MARGIN, y, width, height).fill(HEAD);
      let x = MARGIN;
      cells.forEach((cell, index) => {
        doc.font(head ? "Helvetica-Bold" : "Helvetica").fontSize(9).fillColor(head ? SOFT : INK)
          .text(clean(cell), x + 5, y + 4, { width: widths[index] - 10, align: columns[index].right ? "right" : "left" });
        x += widths[index];
      });
      doc.moveTo(MARGIN, y + height).lineTo(MARGIN + width, y + height).lineWidth(0.5).strokeColor(LINE).stroke();
      doc.y = y + height;
    };
    line(columns.map((column) => column.t), { head: true });
    rows.slice(0, MAX_ROWS).forEach((row) => line(columns.map((column) => column.v(row))));
    doc.y += 4;
    if (rows.length > MAX_ROWS) text(`and ${rows.length - MAX_ROWS} more. The full list is in the TMS.`, { color: SOFT, size: 9 });
  }

  const { inspections, mot, defects, costs } = data;
  const reported = Object.values(defects.reported).reduce((sum, n) => sum + n, 0);
  const spent = costs.rows.reduce((sum, row) => sum + row.cost, 0);
  const unpriced = costs.rows.reduce((sum, row) => sum + row.unpriced, 0);

  if (data.company) text(data.company, { size: 11, color: SOFT, gap: 2 });
  text(`Maintenance report, ${MONTH.format(new Date(`${data.start}T12:00:00Z`))}`, { size: 20, bold: true, gap: 4 });
  text(`${data.trucks} trucks and ${data.trailers} trailers. ${ukDisplayDate(data.start)} to ${ukDisplayDate(data.end)}${data.partMonth ? " (the month is not finished)" : ""}. Made on ${ukDisplayDate(data.today)}.`, { color: SOFT, gap: 12 });

  // Six figures at the top.
  const figures = [
    ["Inspections on time", percent(inspections.onTime, inspections.counted), inspections.counted ? `${inspections.onTime} of ${inspections.counted}` : "None to count", inspections.counted ? inspections.onTime === inspections.counted : null],
    ["MOT passed first time", percent(mot.firstPassed, mot.first), mot.first ? `${mot.firstPassed} of ${mot.first}` : "No MOT this month", mot.first ? mot.firstPassed === mot.first : null],
    ["Inspections overdue now", String(inspections.overdueNow.length), "On the day of this report", !inspections.overdueNow.length],
    ["Defects reported", String(reported), `${defects.resolved} resolved this month`, null],
    ["Days off road", String(data.vorDays), `${new Set(data.offRoad.map((row) => row.registration)).size} trucks or trailers`, null],
    ["Maintenance cost", GBP.format(spent), unpriced ? `${unpriced} jobs have no cost yet` : "All jobs have a cost", null]
  ];
  const boxWidth = (width - 16) / 3;
  const top = doc.y;
  figures.forEach(([label, value, note, good], index) => {
    const x = MARGIN + (index % 3) * (boxWidth + 8);
    const y = top + Math.floor(index / 3) * 72;
    doc.roundedRect(x, y, boxWidth, 64, 5).lineWidth(0.8).strokeColor(LINE).stroke();
    doc.font("Helvetica").fontSize(9).fillColor(SOFT).text(label, x + 10, y + 9, { width: boxWidth - 20 });
    doc.font("Helvetica-Bold").fontSize(17).fillColor(good === null ? INK : good ? GREEN : RED).text(value, x + 10, y + 22, { width: boxWidth - 20 });
    doc.font("Helvetica").fontSize(8.5).fillColor(SOFT).text(note, x + 10, y + 46, { width: boxWidth - 20 });
  });
  doc.y = top + 2 * 72;

  heading("To fix now");
  text("Trucks and trailers that must not be sent out until this is put right.", { color: SOFT, size: 9 });
  table([{ t: "Registration", w: 1, v: (r) => r.registration }, { t: "What is wrong", w: 4, v: (r) => r.detail }], data.actions, "Nothing. Every truck and trailer is road-legal today.");

  heading("Safety inspections");
  table([
    { t: "Registration", w: 2, v: (r) => r.registration }, { t: "Done", w: 2, v: (r) => ukDisplayDate(r.done) },
    { t: "Due by", w: 2, v: (r) => (r.dueBy ? ukDisplayDate(r.dueBy) : "First one recorded") },
    { t: "Result", w: 2, v: (r) => (!r.dueBy ? "Not counted" : r.daysLate ? `${r.daysLate} day${r.daysLate === 1 ? "" : "s"} late` : "On time") }
  ], [...inspections.rows].sort((a, b) => b.daysLate - a.daysLate), "No safety inspections were recorded this month.");

  heading("MOT tests");
  table([
    { t: "Registration", w: 2, v: (r) => r.registration }, { t: "Date", w: 2, v: (r) => ukDisplayDate(r.date) },
    { t: "Result", w: 3, v: (r) => `${r.result === "pass" ? "Pass" : r.result === "prs" ? "Pass after repair at the test" : "Fail"}${r.retest_of ? " (retest)" : ""}` },
    { t: "Reason", w: 4, v: (r) => r.failure_reason || "-" }
  ], mot.rows, "No MOT tests were recorded this month.");

  heading("Defects");
  const bySeverity = ["critical", "high", "medium", "low"].filter((key) => defects.reported[key]).map((key) => `${defects.reported[key]} ${key}`).join(", ");
  text(`${reported} reported${bySeverity ? ` (${bySeverity})` : ""}, ${defects.resolved} resolved${defects.averageDays === null ? "" : `, ${defects.averageDays.toFixed(1)} days on average to resolve`}.`);
  table([
    { t: "Registration", w: 2, v: (r) => r.registration }, { t: "Defect", w: 4, v: (r) => r.defect_type },
    { t: "Severity", w: 2, v: (r) => r.severity }, { t: "Reported", w: 2, v: (r) => ukDisplayDate(r.reported) }
  ], defects.openSerious, "No high or critical defect was open at the end of the period.");

  heading("Off road");
  text("Days are counted from the off road (VOR) records.", { color: SOFT, size: 9 });
  table([
    { t: "Registration", w: 2, v: (r) => r.registration }, { t: "Reason", w: 4, v: (r) => r.reason || "-" }, { t: "Since", w: 2, v: (r) => (r.since ? ukDisplayDate(r.since) : "Not recorded") },
    { t: "Back", w: 2, v: (r) => (r.back ? ukDisplayDate(r.back) : "Still off road") }, { t: "Days this month", w: 2, right: true, v: (r) => r.days ?? "-" }
  ], data.offRoad, "Nothing was off road this month.");

  heading("Cost by truck and trailer");
  table([
    { t: "Registration", w: 3, v: (r) => r.registration }, { t: "Jobs done", w: 2, right: true, v: (r) => r.jobs },
    { t: "Without a cost", w: 2, right: true, v: (r) => r.unpriced || "-" }, { t: "Cost", w: 2, right: true, v: (r) => GBP.format(r.cost) }
  ], costs.rows, "No maintenance was completed this month.");

  heading("Due in the next 30 days");
  table([
    { t: "Registration", w: 2, v: (r) => r.registration }, { t: "Work", w: 4, v: (r) => r.what }, { t: "By", w: 2, v: (r) => ukDisplayDate(r.date) }
  ], data.coming, "Nothing is due in the next 30 days.");

  doc.y += 8;
  text("On time means done by the Sunday of the due week, counted from the inspection before it with the inspection interval set today. \"To fix now\", \"overdue now\" and \"next 30 days\" show the day the report was made. The figures come from the records in the TMS and are not a DVSA approval.", { size: 8.5, color: SOFT });

  const pages = doc.bufferedPageRange().count;
  for (let page = 0; page < pages; page += 1) {
    doc.switchToPage(page);
    doc.page.margins.bottom = 0;
    doc.font("Helvetica").fontSize(8).fillColor(SOFT).text(`Page ${page + 1} of ${pages}`, MARGIN, doc.page.height - 30, { width, align: "right", lineBreak: false });
  }
  doc.end();
  return finished;
}

module.exports = { monthlyReportPdf };
