// First required field that is empty, as { field, message } for a 400 response.
// The form shows the message under that field; `field` is the request body key.
function firstMissing(body, required) {
  for (const [field, message] of required) {
    const value = body?.[field];
    if (value === undefined || value === null || String(value).trim() === "") return { field, message };
  }
  return null;
}

module.exports = { firstMissing };
