require("dotenv").config();
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const pool = require("./connection");

// Never write a password in this file: the code is on GitHub. Set SEED_ADMIN_PASSWORD / SEED_DRIVER_PASSWORD,
// or a random one is made and printed once, only for a login this run creates.
const users = [
  { name: "Fleet Admin",  email: "admin@astrafleet.com",  envKey: "SEED_ADMIN_PASSWORD",  role: "admin"  },
  { name: "Ravi Kumar",   email: "driver@astrafleet.com", envKey: "SEED_DRIVER_PASSWORD", role: "driver" },
];

async function seed() {
  for (const u of users) {
    const [[existing]] = await pool.execute("SELECT id FROM users WHERE email = ?", [u.email]);
    if (existing) {
      console.log(`✓ Already there, password not changed: ${u.email} (${u.role})`);
      continue;
    }
    const fromEnv = process.env[u.envKey];
    const password = fromEnv || crypto.randomBytes(12).toString("base64url");
    const hash = await bcrypt.hash(password, 10);
    await pool.execute(
      "INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)",
      [u.name, u.email, hash, u.role]
    );
    console.log(`✓ Seeded: ${u.email} (${u.role})${fromEnv ? "" : `, password (shown once): ${password}`}`);
  }

  await pool.execute(
    `UPDATE drivers d
     JOIN users u ON u.email = ?
     SET d.user_id = u.id
     WHERE d.employee_code = ? AND d.user_id IS NULL`,
    ["driver@astrafleet.com", "DRV-201"]
  );
  console.log("✓ Linked driver@astrafleet.com to DRV-201");

  console.log("Done.");
  process.exit(0);
}

seed().catch(err => { console.error(err); process.exit(1); });
