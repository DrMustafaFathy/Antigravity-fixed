import fs from 'node:fs';
import path from 'node:path';

// Merges Brave's adblock-resources JSON with core uBlock Origin scriptlets & redirect surrogates
// into a single JSON array consumable by adblock-rust (Engine::use_resources).
// Usage: node merge_ubo_resources.mjs <brave_resources.json> <ubo_core_resources.json> <out.json>

const [, , bravePath, uboPath, outPath] = process.argv;
if (!bravePath || !uboPath || !outPath) {
  console.error('Usage: node merge_ubo_resources.mjs <brave_resources.json> <ubo_core_resources.json> <out.json>');
  process.exit(1);
}

function readJsonArray(filePath) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error(`Expected JSON array in ${filePath}`);
  }
  return parsed;
}

function isValidResource(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.name !== 'string' || !entry.name.trim()) return false;
  if (!Array.isArray(entry.aliases)) return false;
  if (typeof entry.content !== 'string') return false;
  const kindValid =
    entry.kind === 'template' ||
    (entry.kind && typeof entry.kind === 'object' && typeof entry.kind.mime === 'string' && entry.kind.mime.length > 0);
  return Boolean(kindValid);
}

const braveResources = readJsonArray(bravePath);
const uboResources = readJsonArray(uboPath);

const seenKeys = new Set();
const merged = [];

function register(entry) {
  if (!isValidResource(entry)) {
    throw new Error(`Invalid resource entry: ${JSON.stringify(entry && entry.name)}`);
  }
  const key = entry.name.toLowerCase();
  if (seenKeys.has(key)) return false;
  seenKeys.add(key);
  const filteredAliases = [];
  for (const alias of entry.aliases) {
    if (typeof alias !== 'string' || !alias.trim()) continue;
    const ak = alias.toLowerCase();
    if (!seenKeys.has(ak)) {
      seenKeys.add(ak);
      filteredAliases.push(alias);
    }
  }
  merged.push({
    name: entry.name,
    aliases: filteredAliases,
    kind: entry.kind,
    content: entry.content
  });
  return true;
}

let braveCount = 0;
for (const entry of braveResources) {
  if (register(entry)) braveCount++;
}

let uboCount = 0;
for (const entry of uboResources) {
  if (register(entry)) uboCount++;
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(merged), 'utf8');
console.log(`Merged ${braveCount} Brave resources + ${uboCount} uBO core resources = ${merged.length} total into ${outPath}`);
