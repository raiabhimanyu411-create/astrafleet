// Proof of delivery must be a real picture: a drawn signature or a photo. A word like "x" is not proof.
// Accepted: an image data URL (what the web driver panel sends) or plain base64 of a PNG / JPEG / WebP /
// GIF / HEIC image. Links are refused: the server has no upload store, so any https link points at
// someone else's site, proves nothing and can be changed or removed after delivery.
const MIN_IMAGE_CHARS = 100; // even a 1x1 PNG is ~90 base64 characters; a real signature is thousands

const DATA_URL = /^data:image\/(png|jpe?g|webp|gif|heic|heif);base64,([A-Za-z0-9+/=\s]+)$/i;
// First bytes of each image type, as they look in base64.
const IMAGE_BASE64_STARTS = ["iVBORw0KGgo", "/9j/", "UklGR", "R0lGOD", "AAAA"];

function isImageEvidence(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  const dataUrl = text.match(DATA_URL);
  if (dataUrl) return dataUrl[2].replace(/\s+/g, "").length >= MIN_IMAGE_CHARS;
  const bare = text.replace(/\s+/g, "");
  return bare.length >= MIN_IMAGE_CHARS && /^[A-Za-z0-9+/=]+$/.test(bare) && IMAGE_BASE64_STARTS.some(start => bare.startsWith(start));
}

// Returns { field, message } for the first piece of POD evidence that is not an image, or null.
// At least one of signature / photo is still required; that check stays where it was.
function podEvidenceIssue({ signatureData, photoData }) {
  if (signatureData && !isImageEvidence(signatureData)) {
    return { field: "signatureData", message: "The signature must be the picture itself, not a link or text. Ask the customer to sign on the screen, or take a photo of the signed paperwork." };
  }
  if (photoData && !isImageEvidence(photoData)) {
    return { field: "photoData", message: "The delivery photo must be the picture itself, not a link or text. Take the photo again." };
  }
  return null;
}

module.exports = { isImageEvidence, podEvidenceIssue };
