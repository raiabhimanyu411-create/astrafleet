// Runs every scripts/*Test.js. GitHub runs this before each deploy: one failing test and nothing goes live.
//   npm test                          (from the backend folder, all tests)
//   npm test -- maintenanceRulesTest  (only the named ones)
// Needs MySQL on this machine. Each test that needs data gets its own new database, whose name ends in "_test"
// and which is dropped afterwards. No existing database is read or changed.
require("dotenv").config({ quiet: true });
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");

const BACKEND = path.join(__dirname, "..");
const AT_ONCE = 3;
const TIME_LIMIT_MS = 3 * 60 * 1000;
const HEALTH_PORT = 5099;

const host = process.env.DB_HOST || "localhost";
if (!["localhost", "127.0.0.1", "::1"].includes(host) || process.env.NODE_ENV === "production") {
  console.error("Refusing to run: tests only run on a developer's machine or GitHub, with MySQL on the same machine.");
  process.exit(1);
}

// Real keys must never reach a test. An empty value also stops dotenv from filling them in from .env.
const testEnv = {
  ...process.env,
  NODE_ENV: "test",
  SESSION_SECRET: "only-for-tests",
  JWT_SECRET: "",
  ANTHROPIC_API_KEY: "",
  ANTHROPIC_AUTH_TOKEN: "",
  DVLA_API_KEY: "",
  EXPO_ACCESS_TOKEN: "",
  DRIVER_PUSH_ENABLED: "",
  POSTCODE_GEOCODING_ENABLED: "",
};

function runNode(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--require", path.join(__dirname, "testOffline.js"), "--test-reporter=spec", ...args], {
      cwd: BACKEND, env: { ...testEnv, ...env }
    });
    let output = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, TIME_LIMIT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) output += `\nStopped: still running after ${TIME_LIMIT_MS / 1000} seconds.`;
      resolve({ ok: code === 0, output });
    });
  });
}

// The same steps the server takes when it starts, in the same order, but waited for.
const PREPARE = `
  (async () => {
    await require("./utils/legacyUkTimeMigration").runLegacyUkTimeMigration();
    await require("./utils/complianceSchema").ensureComplianceSchema();
    await require("./controllers/jobController").ensureJobCostSchema();
    await require("./utils/dataConsistency").runDataConsistency();
    await require("./controllers/maintenanceController").initializeMaintenance();
  })().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });`;

async function withDatabase(admin, label, work) {
  const name = `astrafleet_${label}_${process.pid}_test`.toLowerCase();
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  try {
    const connection = await mysql.createConnection({ ...connectionOptions, database: name, multipleStatements: true });
    try {
      await connection.query(fs.readFileSync(path.join(BACKEND, "db", "schema.sql"), "utf8"));
    } finally {
      await connection.end();
    }
    return await work({ DB_NAME: name });
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
  }
}

const connectionOptions = {
  host,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  allowPublicKeyRetrieval: true,
};

// The real server must start on an empty database and answer.
async function serverStarts(env) {
  const child = spawn(process.execPath, ["server.js"], { cwd: BACKEND, env: { ...testEnv, ...env, PORT: String(HEALTH_PORT) } });
  let output = "";
  let closed = false;
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  child.on("close", () => { closed = true; });
  let ok = false;
  for (const end = Date.now() + 60000; !ok && !closed && Date.now() < end;) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    ok = await fetch(`http://localhost:${HEALTH_PORT}/api/health`).then((response) => response.ok, () => false);
  }
  if (!closed) {
    child.kill();
    await new Promise((resolve) => child.on("close", resolve));
  }
  return { ok, output };
}

async function runTest(admin, name) {
  const file = path.join("scripts", `${name}.js`);
  const needsSeed = fs.readFileSync(path.join(BACKEND, file), "utf8").includes("_test$/i");
  // The others use no database, or make their own. The name below does not exist, so a mistake cannot reach real data.
  if (!needsSeed) return runNode([file], { DB_NAME: "astrafleet_no_database_test" });
  return withDatabase(admin, name, async (env) => {
    for (const step of [["-e", PREPARE], ["scripts/seedTestScenario.js"]]) {
      const result = await runNode(step, env);
      if (!result.ok) return result;
    }
    return runNode([file], env);
  });
}

async function main() {
  const all = fs.readdirSync(__dirname).filter((file) => file.endsWith("Test.js")).map((file) => file.slice(0, -3));
  const wanted = process.argv.slice(2);
  const unknown = wanted.filter((name) => !all.includes(name));
  if (unknown.length) throw new Error(`No such test: ${unknown.join(", ")}`);

  const admin = mysql.createPool({ ...connectionOptions, connectionLimit: AT_ONCE });
  const queue = (wanted.length ? wanted : all).map((name) => [name, () => runTest(admin, name)]);
  if (!wanted.length) queue.unshift(["server starts", () => withDatabase(admin, "start", serverStarts)]);
  const total = queue.length;
  const failed = [];

  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (queue.length) {
      const [name, run] = queue.shift();
      const started = Date.now();
      const { ok, output } = await run().catch((error) => ({ ok: false, output: error.stack }));
      console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${Math.round((Date.now() - started) / 1000)}s)`);
      if (!ok) failed.push({ name, output });
    }
  }));
  await admin.end();

  for (const { name, output } of failed) console.log(`\n===== ${name} =====\n${output.slice(-6000)}`);
  console.log(failed.length ? `\n${failed.length} of ${total} failed: ${failed.map((test) => test.name).join(", ")}` : `\nAll ${total} passed.`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
