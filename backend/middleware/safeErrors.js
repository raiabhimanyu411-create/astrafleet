// Many handlers answer a crash with { message, error: error.message }. That raw text can name database
// tables and columns ("Data too long for column `fleet_code`…"), which means nothing to an office user
// and tells an attacker about the database. This middleware runs before every API route:
//   - a database "bad value" error (too long, out of range, wrong date, missing value) becomes a 400
//     with a plain message pointing at the box, because it is the input, not the server, that is wrong;
//   - any other 5xx keeps its plain message, and the raw error is logged on the server, not sent.
const DATA_ERRORS = [
  [/Data too long for column [`'"]?(\w+)/i, label => `${label} is too long. Shorten it and save again.`],
  [/Out of range value for column [`'"]?(\w+)/i, label => `${label} is too big or too small. Check the number.`],
  [/Incorrect (?:date|datetime|time) value: .* for column (?:[`'"]?\w+[`'"]?\.)*[`'"]?(\w+)/i, label => `${label} is not a real date. Check the day, month and year.`],
  [/Incorrect (?:integer|decimal|double) value: .* for column (?:[`'"]?\w+[`'"]?\.)*[`'"]?(\w+)/i, label => `${label} must be a number.`],
  [/Column [`'"]?(\w+)[`'"]? cannot be null/i, label => `Enter the ${/^[A-Z]{2}/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1)}.`],
  [/Data truncated for column [`'"]?(\w+)/i, label => `${label} has a value that is not allowed. Choose one from the list.`]
];

const humanLabel = column => {
  const words = String(column).replace(/_gbp$/, "").replace(/_id$/, "").replace(/_/g, " ").trim()
    .replace(/\b(mot|vat|gps|eta|pod|cpc|hgv)\b/gi, word => word.toUpperCase());
  return words.charAt(0).toUpperCase() + words.slice(1);
};

function dataErrorBody(raw) {
  for (const [pattern, message] of DATA_ERRORS) {
    const match = String(raw || "").match(pattern);
    if (match) return { field: match[1], message: message(humanLabel(match[1])) };
  }
  return null;
}

function safeErrors(req, res, next) {
  const json = res.json.bind(res);
  res.json = body => {
    if (res.statusCode >= 500 && body && typeof body === "object" && typeof body.error === "string") {
      const { error: raw, ...rest } = body;
      console.error(`[API ${res.statusCode}] ${req.method} ${req.originalUrl}: ${raw}`);
      const dataError = dataErrorBody(raw);
      if (dataError) {
        res.status(400);
        return json(dataError);
      }
      return json({ ...rest, message: rest.message || "Something went wrong on the server. Try again, and tell your administrator if it keeps happening." });
    }
    return json(body);
  };
  next();
}

module.exports = { safeErrors, dataErrorBody };
