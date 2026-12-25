// Where the keeper's signing key comes from. The key is only ever read from an encrypted keystore
// file at start-up; it is never taken from the command line, a plain environment variable or a
// config file, and it is never logged.
import { createDecipheriv, pbkdf2Sync, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { bytesToHex, getAddress, hexToBytes, keccak256, type Account, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

type Keystore = {
  version: number;
  crypto?: KeystoreCrypto;
  Crypto?: KeystoreCrypto;
};
type KeystoreCrypto = {
  cipher: string;
  ciphertext: string;
  cipherparams: { iv: string };
  kdf: string;
  kdfparams: { dklen: number; salt: string; n?: number; r?: number; p?: number; c?: number; prf?: string };
  mac: string;
};

/** Decrypts a Web3 Secret Storage (version 3) keystore, the format `cast wallet import` writes. */
export function decryptKeystore(json: string, password: string): Hex {
  const keystore = JSON.parse(json) as Keystore;
  const crypto = keystore.crypto ?? keystore.Crypto;
  if (keystore.version !== 3 || !crypto) throw new Error("not a version 3 keystore");
  if (crypto.cipher !== "aes-128-ctr") throw new Error(`unsupported cipher ${crypto.cipher}`);

  const salt = Buffer.from(crypto.kdfparams.salt, "hex");
  const { dklen } = crypto.kdfparams;
  let derived: Buffer;
  if (crypto.kdf === "scrypt") {
    const { n, r, p } = crypto.kdfparams;
    derived = scryptSync(password, salt, dklen, { N: n!, r: r!, p: p!, maxmem: 1024 * 1024 * 1024 });
  } else if (crypto.kdf === "pbkdf2") {
    if (crypto.kdfparams.prf !== "hmac-sha256") throw new Error("unsupported pbkdf2 prf");
    derived = pbkdf2Sync(password, salt, crypto.kdfparams.c!, dklen, "sha256");
  } else {
    throw new Error(`unsupported kdf ${crypto.kdf}`);
  }

  const ciphertext = Buffer.from(crypto.ciphertext, "hex");
  const mac = hexToBytes(keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])));
  const expected = Buffer.from(crypto.mac, "hex");
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) throw new Error("wrong keystore password");

  const decipher = createDecipheriv("aes-128-ctr", derived.subarray(0, 16), Buffer.from(crypto.cipherparams.iv, "hex"));
  return bytesToHex(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}

export type Signer = { account: Account | Address; address: Address; kind: "keystore" | "unlocked" };

/**
 * KEEPER_KEYSTORE + KEEPER_KEYSTORE_PASSWORD_FILE: an encrypted keystore and a file holding its password.
 * KEEPER_UNLOCKED_ACCOUNT: an account the node itself signs for. Local test network only.
 */
export function loadSigner(env: NodeJS.ProcessEnv, chainId: number): Signer {
  const keystorePath = env.KEEPER_KEYSTORE;
  const unlocked = env.KEEPER_UNLOCKED_ACCOUNT;
  if (keystorePath) {
    const passwordFile = env.KEEPER_KEYSTORE_PASSWORD_FILE;
    if (!passwordFile) throw new Error("KEEPER_KEYSTORE needs KEEPER_KEYSTORE_PASSWORD_FILE");
    const password = readFileSync(passwordFile, "utf8").replace(/\r?\n$/, "");
    const account = privateKeyToAccount(decryptKeystore(readFileSync(keystorePath, "utf8"), password));
    return { account, address: account.address, kind: "keystore" };
  }
  if (unlocked) {
    if (chainId !== 31337) throw new Error("KEEPER_UNLOCKED_ACCOUNT is for the local test network (chain 31337) only");
    if (!/^0x[0-9a-fA-F]{40}$/.test(unlocked)) throw new Error("KEEPER_UNLOCKED_ACCOUNT is not an address");
    // Accept any capitalisation; the checksummed form is what the rest of the code uses.
    const address = getAddress(unlocked.toLowerCase());
    return { account: address, address, kind: "unlocked" };
  }
  throw new Error("no signer: set KEEPER_KEYSTORE and KEEPER_KEYSTORE_PASSWORD_FILE");
}
