// Which uploaded files are accepted. Files arrive as data URLs ("data:<type>;base64,<content>") and are
// opened again later in an office browser, so a web page, an SVG (it can hold a script) or a link must
// not be stored as a "document". Both the declared type and the first bytes of the content are checked:
// renaming evil.html to scan.pdf does not get it through.
const PDF = "application/pdf";
const OFFICE_TYPES = new Set([
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
]);
const IMAGE_TYPE = /^image\/(png|jpe?g|pjpeg|webp|gif|bmp|x-ms-bmp|tiff?|heic|heif|avif)$/;
// Sent by browsers that do not know the file's type (HEIC on Windows, Word files without Office).
const UNKNOWN_TYPES = new Set(["", "application/octet-stream"]);

const FILE_MESSAGE = "This file cannot be used. Attach a photo (JPG, PNG, HEIC), a PDF, or a Word or Excel file.";

const startsWith = (buffer, ...bytes) => bytes.every((byte, index) => buffer[index] === byte);

function contentKind(buffer) {
  const text = buffer.toString("latin1");
  if (text.includes("%PDF-")) return "pdf";
  if (startsWith(buffer, 0x89, 0x50, 0x4e, 0x47) || startsWith(buffer, 0xff, 0xd8, 0xff)) return "image";
  if (text.startsWith("GIF8") || text.startsWith("BM")) return "image";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image";
  if (startsWith(buffer, 0x49, 0x49, 0x2a, 0x00) || startsWith(buffer, 0x4d, 0x4d, 0x00, 0x2a)) return "image";
  if (text.slice(4, 8) === "ftyp") return "image"; // HEIC / HEIF / AVIF
  if (startsWith(buffer, 0x50, 0x4b, 0x03, 0x04) || startsWith(buffer, 0xd0, 0xcf, 0x11, 0xe0)) return "office";
  return null;
}

// null when the file is fine, otherwise a plain message for the user.
function fileIssue(value) {
  const match = /^data:([^;,]*)[^,]*;base64,/i.exec(String(value || "").trim().slice(0, 300));
  if (!match) return FILE_MESSAGE;
  const type = match[1].trim().toLowerCase();
  const content = String(value).trim().slice(match[0].length, match[0].length + 1400);
  const kind = contentKind(Buffer.from(content, "base64"));
  if (!kind) return FILE_MESSAGE;
  if (UNKNOWN_TYPES.has(type)) return null;
  const allowed = kind === "pdf" ? type === PDF : kind === "image" ? IMAGE_TYPE.test(type) : OFFICE_TYPES.has(type);
  return allowed ? null : FILE_MESSAGE;
}

// Body fields of the maintenance API that carry a file.
const FILE_FIELDS = [
  "bill_attachment_data", "billAttachmentData", "attachmentData",
  "inspection_document", "inspectionDocument", "brake_document", "brakeDocument",
  "wheel_retorque_document", "wheelRetorqueDocument", "repair_document", "repairDocument",
  "document", "evidence"
];

// Express middleware: refuses a request whose attached file is not an accepted type.
function checkUploads(req, res, next) {
  const bodies = [req.body, ...(Array.isArray(req.body?.items) ? req.body.items : [])];
  for (const body of bodies) {
    if (!body || typeof body !== "object") continue;
    for (const field of FILE_FIELDS) {
      if (!body[field]) continue;
      const message = fileIssue(body[field]);
      if (message) return res.status(400).json({ field, message });
    }
  }
  return next();
}

// Driver expense receipts. The mobile app sends these too, so values that are not a file in our format
// are left alone unless they are clearly unsafe: a data URL of another type, or a link.
function receiptIssue(value) {
  const text = String(value || "").trim();
  if (/^data:/i.test(text)) return fileIssue(text);
  return /^(?:https?|ftp|javascript|vbscript|blob):/i.test(text) ? FILE_MESSAGE : null;
}

module.exports = { checkUploads, fileIssue, receiptIssue };
