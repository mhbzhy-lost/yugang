import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const KERNEL_REL_DIR = "referee/kernel";
const LOCK_REL_PATH = "spec/kernel.lock";

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

export function computeKernelHashes(repoRoot) {
  const kernelDir = path.join(repoRoot, KERNEL_REL_DIR);
  if (!fs.existsSync(kernelDir)) return {};
  const entries = fs.readdirSync(kernelDir, { withFileTypes: true });
  const hashes = {};
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"))
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    const rel = `${KERNEL_REL_DIR}/${name}`;
    hashes[rel] = sha256File(path.join(kernelDir, name));
  }
  return hashes;
}

export function writeKernelLock(repoRoot) {
  const hashes = computeKernelHashes(repoRoot);
  const lockPath = path.join(repoRoot, LOCK_REL_PATH);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = {
    version: 1,
    algorithm: "sha256",
    files: hashes,
  };
  fs.writeFileSync(lockPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return hashes;
}

export function verifyKernelLockAgainstText(repoRoot, lockText) {
  if (typeof lockText !== "string" || lockText.trim() === "") {
    return { ok: false, mismatches: [`missing or empty lockfile: ${LOCK_REL_PATH}`] };
  }

  let parsed;
  try {
    parsed = JSON.parse(lockText);
  } catch (err) {
    return { ok: false, mismatches: [`invalid JSON in ${LOCK_REL_PATH}: ${err.message}`] };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    !parsed.files ||
    typeof parsed.files !== "object" ||
    Array.isArray(parsed.files)
  ) {
    return { ok: false, mismatches: [`invalid files map in ${LOCK_REL_PATH}`] };
  }

  const expected = parsed.files;
  const actual = computeKernelHashes(repoRoot);
  if (Object.keys(expected).length === 0 || Object.keys(actual).length === 0) {
    return { ok: false, mismatches: [`empty kernel files map in ${LOCK_REL_PATH} or ${KERNEL_REL_DIR}`] };
  }

  const mismatches = [];
  const allKeys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of [...allKeys].sort()) {
    if (!(key in expected)) {
      mismatches.push(`unexpected kernel file: ${key}`);
    } else if (!(key in actual)) {
      mismatches.push(`missing kernel file: ${key}`);
    } else if (expected[key] !== actual[key]) {
      mismatches.push(`hash mismatch: ${key}`);
    }
  }

  return { ok: mismatches.length === 0, mismatches };
}

export function verifyKernelLock(repoRoot) {
  const lockPath = path.join(repoRoot, LOCK_REL_PATH);
  if (!fs.existsSync(lockPath)) {
    return { ok: false, mismatches: [`missing lockfile: ${LOCK_REL_PATH}`] };
  }
  return verifyKernelLockAgainstText(repoRoot, fs.readFileSync(lockPath, "utf8"));
}
