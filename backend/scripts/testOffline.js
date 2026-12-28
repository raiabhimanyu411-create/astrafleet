// Loaded before every test by runAllTests.js: tests must give the same result whether or not outside services
// (maps, postcodes, push) answer, so only calls to this machine are let through. A test's own fake fetch still works.
const realFetch = global.fetch;
global.fetch = async (url, options) => {
  const { hostname } = new URL(typeof url === "string" || url instanceof URL ? url : url.url);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname)) throw new Error(`Outside calls are off in tests: ${hostname}`);
  return realFetch(url, options);
};
