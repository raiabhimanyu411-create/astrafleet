// What a person types or pastes in the Maintenance sheet, and how it is shown. Dates are always UK order (day first).
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "5/3/27", "05-03-2027", "5 Mar 2027", "2027-03-05" or "5/3" (this year) -> "2027-03-05". Not a date -> null.
export function parseSheetDate(text, today) {
  const clean = String(text || "").trim().toLowerCase().replace(/^w\/c\s+/, "").replace(/\s+00:00(:00)?$/, "");
  let year;
  let month;
  let day;
  const iso = clean.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  const numbers = clean.match(/^(\d{1,2})[/\-. ](\d{1,2})(?:[/\-. ](\d{4}|\d{2}))?$/);
  const words = clean.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s\-/.]*([a-z]{3,9})\.?(?:[\s\-/.,]*(\d{4}|\d{2}))?$/);
  if (iso) [year, month, day] = iso.slice(1).map(Number);
  else if (numbers) [day, month, year] = [Number(numbers[1]), Number(numbers[2]), numbers[3]];
  else if (words) {
    month = MONTHS.findIndex((name) => words[2].startsWith(name)) + 1;
    [day, year] = [Number(words[1]), words[3]];
  } else return null;
  year = year === undefined ? Number(today.slice(0, 4)) : Number(year) + (String(year).length === 2 ? 2000 : 0);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (!month || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

export function showDate(key) {
  return key ? `${key.slice(8, 10)}/${key.slice(5, 7)}/${key.slice(0, 4)}` : "";
}

export function addDays(key, days) {
  const date = new Date(`${key}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function weekStart(key) {
  return addDays(key, -((new Date(`${key}T12:00:00Z`).getUTCDay() + 6) % 7));
}

// Cells copied from Excel or Google Sheets: tabs between cells, new lines between rows, quotes around cells that
// hold a tab, a new line or a quote themselves.
export function parseClipboard(text) {
  const rows = [[""]];
  const source = String(text || "").replace(/\r\n?/g, "\n").replace(/\n$/, "");
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    const row = rows[rows.length - 1];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') { row[row.length - 1] += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else row[row.length - 1] += char;
    } else if (char === '"' && row[row.length - 1] === "" && /"(\t|\n|$)/.test(source.slice(i + 1))) quoted = true;
    else if (char === "\t") row.push("");
    else if (char === "\n") rows.push([""]);
    else row[row.length - 1] += char;
  }
  return rows;
}

export function toClipboard(rows) {
  return rows.map((row) => row.map((cell) => (/[\t\n"]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join("\t")).join("\n");
}

// A cell that starts like a formula is stored as text, so opening the file in Excel never runs it.
export function toCsv(rows) {
  const cell = (value) => {
    const text = /^[=+\-@\t]/.test(value) ? `'${value}` : value;
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return `\uFEFF${rows.map((row) => row.map((value) => cell(String(value ?? ""))).join(",")).join("\r\n")}`;
}
