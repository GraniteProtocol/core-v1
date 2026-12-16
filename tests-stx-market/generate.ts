// Generates a throwaway Clarinet project whose market token is the native-STX SIP-010 facade.
//
// Only the market token references change: every `.mock-usdc` in the copied contracts becomes
// `.stx-sip010`, which is the same substitution the production bake performs for a market token.
// The repo's own contracts are never touched.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
export const PROJECT_DIR = join(HERE, ".project");
export const MANIFEST_PATH = join(PROJECT_DIR, "Clarinet.toml");
export const DEVNET_PROJECT_DIR = join(HERE, ".project-devnet");
export const DEVNET_MANIFEST_PATH = join(DEVNET_PROJECT_DIR, "Clarinet.toml");

// Contracts whose `.mock-usdc` reference is the test-only mock token itself, not the market asset.
const SKIP_SUBSTITUTION = new Set(["contracts/test/mock-usdc.clar", "contracts/test/faucet.clar"]);

// Funds contract principals with native STX on the devnet (makeSTXTokenTransfer only reaches standard
// principals). Test-only, present in the generated project only.
const STX_FUND_CONTRACT = `;; SPDX-License-Identifier: BUSL-1.1

(define-public (fund (amount uint) (recipient principal))
  (stx-transfer? amount tx-sender recipient))
`;

const STX_FUND_MANIFEST_ENTRY = `
[contracts.stx-fund]
path = 'contracts/test/stx-fund.clar'
clarity_version = 3
epoch = 3.0
`;

function copyTree(src: string, dest: string, transform?: (rel: string, text: string) => string): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src)) {
    const from = join(src, entry);
    const to = join(dest, entry);
    const stat = statSync(from);
    if (stat.isDirectory()) {
      copyTree(from, to, transform);
    } else if (transform && entry.endsWith(".clar")) {
      const rel = from.slice(REPO_ROOT.length + 1);
      writeFileSync(to, transform(rel, readFileSync(from, "utf8")));
    } else {
      cpSync(from, to);
    }
  }
}

function writeProject(targetDir: string): string {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });

  const manifestText = readFileSync(join(REPO_ROOT, "Clarinet.toml"), "utf8") + STX_FUND_MANIFEST_ENTRY;
  writeFileSync(join(targetDir, "Clarinet.toml"), manifestText);
  // Copy only the simulation settings the generated project needs. Never copy Mainnet.toml: it is
  // gitignored and holds live deployer mnemonics.
  for (const file of ["Devnet.toml", "Testnet.toml"]) {
    const from = join(REPO_ROOT, "settings", file);
    if (existsSync(from)) {
      mkdirSync(join(targetDir, "settings"), { recursive: true });
      cpSync(from, join(targetDir, "settings", file));
    }
  }
  copyTree(join(REPO_ROOT, "contracts"), join(targetDir, "contracts"), (rel, text) => {
    if (SKIP_SUBSTITUTION.has(rel)) return text;
    return text.replaceAll(".mock-usdc", ".stx-sip010");
  });
  writeFileSync(join(targetDir, "contracts/test/stx-fund.clar"), STX_FUND_CONTRACT);
  return join(targetDir, "Clarinet.toml");
}

export function generateProject(): string {
  return writeProject(PROJECT_DIR);
}

export function generateDevnetProject(): string {
  return writeProject(DEVNET_PROJECT_DIR);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = generateProject();
  console.log(`generated STX-market project: ${manifest}`);
}
