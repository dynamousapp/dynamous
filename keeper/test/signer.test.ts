import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { decryptKeystore, loadSigner } from "../src/signer.ts";

/** A throwaway keystore made by foundry's `cast`, so the decryption is checked against another implementation. */
function throwawayKeystore() {
  const dir = mkdtempSync(join(tmpdir(), "keeper-test-"));
  const out = execFileSync("cast", ["wallet", "new", dir, "--unsafe-password", "correct horse"], { encoding: "utf8" });
  const address = /0x[0-9a-fA-F]{40}/.exec(out)![0];
  const file = join(dir, readdirSync(dir)[0]);
  return { dir, file, address };
}

test("decrypts a keystore written by cast, and rejects a wrong password", () => {
  const { dir, file, address } = throwawayKeystore();
  try {
    const json = readFileSync(file, "utf8");
    assert.equal(privateKeyToAccount(decryptKeystore(json, "correct horse")).address.toLowerCase(), address.toLowerCase());
    assert.throws(() => decryptKeystore(json, "wrong"), /wrong keystore password/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("loads the signer from a keystore and a password file", () => {
  const { dir, file, address } = throwawayKeystore();
  try {
    const passwordFile = join(dir, "password");
    writeFileSync(passwordFile, "correct horse\n");
    const signer = loadSigner({ KEEPER_KEYSTORE: file, KEEPER_KEYSTORE_PASSWORD_FILE: passwordFile }, 4663);
    assert.equal(signer.address.toLowerCase(), address.toLowerCase());
    assert.equal(signer.kind, "keystore");
    assert.throws(() => loadSigner({ KEEPER_KEYSTORE: file }, 4663), /PASSWORD_FILE/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("an unlocked account is accepted on the local network only", () => {
  const account = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  assert.equal(loadSigner({ KEEPER_UNLOCKED_ACCOUNT: account }, 31337).kind, "unlocked");
  // Any capitalisation is accepted and normalised.
  assert.equal(loadSigner({ KEEPER_UNLOCKED_ACCOUNT: account.toUpperCase().replace("0X", "0x") }, 31337).address, account);
  assert.throws(() => loadSigner({ KEEPER_UNLOCKED_ACCOUNT: account }, 4663), /local test network/);
  assert.throws(() => loadSigner({ KEEPER_UNLOCKED_ACCOUNT: "0x123" }, 31337), /not an address/);
  assert.throws(() => loadSigner({}, 4663), /no signer/);
});
