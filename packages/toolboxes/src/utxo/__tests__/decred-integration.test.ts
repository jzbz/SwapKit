import { describe, expect, it, spyOn } from "bun:test";
import { AssetValue, Chain, DerivationPath, RequestClient } from "@swapkit/helpers";
import {
  addressToScript,
  calcSignatureHash,
  mainnet as dcrMainnet,
  extractNullData,
  SigHashType,
  Transaction,
  verifyHash,
} from "dcr-ts";
import { compileDecredMemo, getUtxoToolbox } from "../index";

describe("UTXO Toolbox Decred Integration", () => {
  const testPhrase = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

  it("should create Decred toolbox through main UTXO toolbox factory", async () => {
    const toolbox = await getUtxoToolbox(Chain.Decred);

    expect(toolbox).toBeDefined();
    expect(typeof toolbox.validateAddress).toBe("function");
    expect(typeof toolbox.getBalance).toBe("function");
    expect(typeof toolbox.getFeeRates).toBe("function");
    expect(typeof toolbox.broadcastTx).toBe("function");
    expect(typeof toolbox.createTransaction).toBe("function");
    expect(typeof toolbox.transfer).toBe("function");
  });

  it("should derive deterministic Decred mainnet addresses and validate checksums", async () => {
    const toolbox0 = await getUtxoToolbox(Chain.Decred, { index: 0, phrase: testPhrase });
    const toolbox1 = await getUtxoToolbox(Chain.Decred, { index: 1, phrase: testPhrase });

    const addr0 = await toolbox0.getAddress();
    const addr1 = await toolbox1.getAddress();

    expect(addr0).toBe("Dso5BhFYjnymYwAzsCDEUENmmh7Y9TA4FM7");
    expect(addr1?.startsWith("Ds")).toBe(true);
    expect(addr0).not.toBe(addr1);
    expect(toolbox0.validateAddress(addr0 || "")).toBe(true);
    expect(toolbox0.validateAddress(addr1 || "")).toBe(true);

    // Tampered checksum and non-Decred addresses must fail
    expect(toolbox0.validateAddress("Dso5BhFYjnymYwAzsCDEUENmmh7Y9TA4FM8")).toBe(false);
    expect(toolbox0.validateAddress("1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2")).toBe(false);
    expect(toolbox0.validateAddress("bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh")).toBe(false);
    expect(toolbox0.validateAddress("")).toBe(false);
  });

  it("should create keys and WIF for SLIP-0044 Decred derivation path", async () => {
    const toolbox = await getUtxoToolbox(Chain.Decred, { phrase: testPhrase });

    const keys = toolbox.createKeysForPath({ derivationPath: DerivationPath.DCR, phrase: testPhrase });
    expect(keys.address).toBe("Dso5BhFYjnymYwAzsCDEUENmmh7Y9TA4FM7");
    expect(keys.publicKey.length).toBe(33);
    expect(keys.privateKey.length).toBe(32);

    const wif = toolbox.getPrivateKeyFromMnemonic({ derivationPath: DerivationPath.DCR, phrase: testPhrase });
    expect(wif.startsWith("Pm")).toBe(true);
    expect(wif.length).toBeGreaterThan(50);
  });

  it("should compile OP_RETURN memos up to 256 bytes and reject 257 bytes", () => {
    const swapMemo = "=:BTC.BTC:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";
    const s1 = compileDecredMemo(swapMemo);
    expect(s1[0]).toBe(0x6a);
    const d1 = extractNullData(s1);
    expect(d1).not.toBeNull();
    expect(Buffer.from(d1 ?? new Uint8Array()).toString("utf8")).toBe(swapMemo);

    const mayaMemo = `=:ETH.ETH:${"a".repeat(245)}`;
    const s255 = compileDecredMemo(mayaMemo);
    expect(s255[1]).toBe(0x4c);
    const d255 = extractNullData(s255);
    expect(d255).not.toBeNull();
    expect(Buffer.from(d255 ?? new Uint8Array()).toString("utf8")).toBe(mayaMemo);

    const maxMemo = "m".repeat(256);
    const s256 = compileDecredMemo(maxMemo);
    expect(s256[1]).toBe(0x4d);
    const d256 = extractNullData(s256);
    expect(d256).not.toBeNull();
    expect(Buffer.from(d256 ?? new Uint8Array()).toString("utf8")).toBe(maxMemo);

    expect(() => compileDecredMemo("m".repeat(257))).toThrow();
  });

  it("should fail over from data.dcr.pw to dcrdata.org, sign with valid low-S ECDSA, and broadcast swap tx", async () => {
    const toolbox0 = await getUtxoToolbox(Chain.Decred, { index: 0, phrase: testPhrase });
    const toolbox1 = await getUtxoToolbox(Chain.Decred, { index: 1, phrase: testPhrase });

    const sender = (await toolbox0.getAddress()) as string;
    const recipient = (await toolbox1.getAddress()) as string;
    const senderScript = addressToScript(sender, dcrMainnet);
    const senderScriptHex = Buffer.from(senderScript).toString("hex");
    const sampleTxid = "b2".repeat(32);

    const getSpy = spyOn(RequestClient, "get").mockImplementation((url: string | URL) => {
      const s = String(url);
      // Simulate primary data.dcr.pw outage on UTXO fetch -> must fall back to dcrdata.org
      if (s.startsWith("https://data.dcr.pw/insight/api/addr/") && s.endsWith("/utxo")) {
        return Promise.reject(new Error("primary 502"));
      }
      if (s.startsWith("https://dcrdata.org/insight/api/addr/") && s.endsWith("/utxo")) {
        return Promise.resolve([
          {
            address: sender,
            amount: 2.0,
            atoms: 200_000_000,
            confirmations: 6,
            satoshis: 200_000_000,
            scriptPubKey: senderScriptHex,
            txid: sampleTxid,
            vout: 0,
          },
        ] as any);
      }
      if (s.includes("/insight/api/utils/estimatefee")) {
        return Promise.resolve({ "6": 0.0001 } as any);
      }
      return Promise.reject(new Error(`Unexpected GET ${s}`));
    });

    let capturedRawHex = "";
    const postSpy = spyOn(RequestClient, "post").mockImplementation((url: string | URL, opts?: any) => {
      const s = String(url);
      if (s.endsWith("/insight/api/tx/send")) {
        const parsed = JSON.parse(opts?.body as string) as { rawtx: string };
        capturedRawHex = parsed.rawtx;
        const tx = Transaction.fromBytes(new Uint8Array(Buffer.from(capturedRawHex, "hex")));
        return Promise.resolve({ txid: tx.txid() } as any);
      }
      return Promise.reject(new Error(`Unexpected POST ${s}`));
    });

    try {
      const memo = "=:BTC.BTC:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";
      const txid = await toolbox0.transfer({
        assetValue: AssetValue.from({ chain: Chain.Decred, value: 0.5 }),
        memo,
        recipient,
      });

      expect(txid).toMatch(/^[0-9a-f]{64}$/);
      const decoded = Transaction.fromBytes(new Uint8Array(Buffer.from(capturedRawHex, "hex")));
      expect(decoded.txid()).toBe(txid);
      expect(decoded.inputs).toHaveLength(1);
      expect(decoded.outputs).toHaveLength(3); // recipient + change + OP_RETURN
      expect(decoded.outputs[0]?.value).toBe(50_000_000n);
      expect(decoded.outputs[2]?.value).toBe(0n);
      const memoOut = decoded.outputs[2];
      expect(memoOut).toBeDefined();
      const extracted = memoOut ? extractNullData(memoOut.pkScript) : null;
      expect(extracted).not.toBeNull();
      expect(Buffer.from(extracted ?? new Uint8Array()).toString("utf8")).toBe(memo);

      const sigScript = decoded.inputs[0]?.signatureScript ?? new Uint8Array();
      const sigPushLen = sigScript[0] ?? 0;
      const sigWithType = sigScript.subarray(1, 1 + sigPushLen);
      expect(sigWithType[sigWithType.length - 1]).toBe(SigHashType.All);
      const derSig = sigWithType.subarray(0, sigWithType.length - 1);
      const pubLen = sigScript[1 + sigPushLen] ?? 0;
      expect(pubLen).toBe(33);
      const pubKey = sigScript.subarray(2 + sigPushLen, 2 + sigPushLen + pubLen);
      const sighash = calcSignatureHash(senderScript, SigHashType.All, decoded, 0);
      expect(verifyHash(sighash, derSig, pubKey)).toBe(true);
    } finally {
      getSpy.mockRestore();
      postSpy.mockRestore();
    }
  });

  it("should fetch balance via Decred Insight API with primary->secondary failover", async () => {
    const toolbox = await getUtxoToolbox(Chain.Decred);
    const addr = "Dso5BhFYjnymYwAzsCDEUENmmh7Y9TA4FM7";
    const getSpy = spyOn(RequestClient, "get").mockImplementation((url: string | URL) => {
      const s = String(url);
      if (s.startsWith("https://data.dcr.pw/insight/api/addr/")) {
        return Promise.reject(new Error("primary down"));
      }
      if (s.startsWith("https://dcrdata.org/insight/api/addr/")) {
        return Promise.resolve({
          addrStr: addr,
          balance: 12.3456789,
          balanceSat: 1_234_567_890,
          unconfirmedBalance: 0,
          unconfirmedBalanceSat: 0,
        } as any);
      }
      return Promise.reject(new Error(`Unexpected GET ${s}`));
    });

    try {
      const balances = await toolbox.getBalance(addr);
      expect(balances).toHaveLength(1);
      expect(balances[0]?.chain).toBe(Chain.Decred);
      expect(balances[0]?.getBaseValue("string")).toBe("1234567890");
    } finally {
      getSpy.mockRestore();
    }
  });
});
