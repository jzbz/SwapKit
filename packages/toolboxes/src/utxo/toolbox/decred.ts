import { mnemonicToSeedSync } from "@scure/bip39";
import {
  AssetValue,
  Chain,
  type ChainSigner,
  type DerivationPathArray,
  derivationPathToString,
  FeeOption,
  NetworkDerivationPath,
  SwapKitError,
  updateDerivationPath,
} from "@swapkit/helpers";
import {
  addressToScript,
  mainnet as dcrMainnet,
  ExtendedKey,
  encodeWif,
  isValidAddress,
  MAX_DATA_CARRIER_SIZE,
  nullDataScript,
  outPointFromTxid,
  type P2PKHInputToSign,
  signP2PKHInputs,
  Transaction,
  TxTree,
} from "dcr-ts";
import { match, P } from "ts-pattern";
import { createDecredUtxoApi, getDustThreshold, getUtxoApi } from "../helpers";
import type { TargetOutput, UTXOBuildTxParams, UTXOTransferParams, UTXOType } from "../types";
import { validateDecredAddress } from "./validators";

const DCR_TX_OVERHEAD = 16;
const DCR_P2PKH_INPUT_BYTES = 165;
const DCR_P2PKH_OUTPUT_BYTES = 36;
const DCR_MIN_TX_FEE = 1000;

export type DecredUnsignedTx = {
  tx: Transaction;
  inputs: UTXOType[];
  outputs: TargetOutput[];
  sender: string;
  fee: number;
};

export type DecredSigner = ChainSigner<DecredUnsignedTx, string>;

export function compileDecredMemo(memo: string): Uint8Array {
  const bytes = new TextEncoder().encode(memo);
  if (bytes.length > MAX_DATA_CARRIER_SIZE) {
    throw new SwapKitError("toolbox_utxo_invalid_params", {
      error: `OP_RETURN memo exceeds Decred's ${MAX_DATA_CARRIER_SIZE}-byte standard limit (${bytes.length} bytes)`,
    });
  }
  return nullDataScript(bytes);
}

function varIntLen(n: number): number {
  if (n < 0xfd) return 1;
  if (n <= 0xffff) return 3;
  return 5;
}

export function estimateDecredTxSize(inputCount: number, outputCount: number, memoScriptBytes = 0): number {
  let size = DCR_TX_OVERHEAD + inputCount * DCR_P2PKH_INPUT_BYTES + outputCount * DCR_P2PKH_OUTPUT_BYTES;
  if (memoScriptBytes > 0) {
    size += 8 + 2 + varIntLen(memoScriptBytes) + memoScriptBytes;
  }
  return size;
}

export function calculateDecredFee(
  inputCount: number,
  outputCount: number,
  feeRate: number,
  memoScriptBytes = 0,
): number {
  const bytes = estimateDecredTxSize(inputCount, outputCount, memoScriptBytes);
  return Math.max(DCR_MIN_TX_FEE, Math.ceil(bytes * feeRate));
}

function resolveDcrSubScript(utxo: UTXOType, sender: string): Uint8Array {
  if (utxo.witnessUtxo?.script && utxo.witnessUtxo.script.length > 0) {
    return new Uint8Array(utxo.witnessUtxo.script);
  }
  return addressToScript(sender, dcrMainnet);
}

function deriveDecredKey(phrase: string, derivationPath: string): ExtendedKey {
  const seed = mnemonicToSeedSync(phrase);
  const seedBytes = new Uint8Array(seed.buffer, seed.byteOffset, seed.byteLength);
  return ExtendedKey.fromSeed(seedBytes, dcrMainnet).derivePath(derivationPath);
}

function createDecredSignerFromPhrase({
  phrase,
  derivationPath,
}: {
  phrase: string;
  derivationPath: string;
}): DecredSigner {
  const child = deriveDecredKey(phrase, derivationPath);
  const address = child.address();
  const privateKey = child.privateKeyBytes();

  return {
    getAddress: () => Promise.resolve(address),
    signTransaction: ({ tx, inputs, sender }: DecredUnsignedTx) => {
      const toSign: P2PKHInputToSign[] = inputs.map((utxo, idx) => ({
        idx,
        privateKey,
        subScript: resolveDcrSubScript(utxo, sender),
      }));
      signP2PKHInputs(tx, toSign);
      return Promise.resolve(Buffer.from(tx.serialize()).toString("hex"));
    },
  };
}

function selectDecredUtxos({
  utxos,
  amount,
  rate,
  memoScriptLen,
  dustThreshold,
  assetValue,
  sender,
}: {
  utxos: UTXOType[];
  amount: number;
  rate: number;
  memoScriptLen: number;
  dustThreshold: number;
  assetValue: AssetValue;
  sender: string;
}) {
  const sorted = [...utxos].sort((a, b) => b.value - a.value);
  const selected: UTXOType[] = [];
  let accumulated = 0;
  let fee = 0;
  let changeAmount = 0;

  for (const utxo of sorted) {
    selected.push(utxo);
    accumulated += utxo.value;

    const feeWithChange = calculateDecredFee(selected.length, 2, rate, memoScriptLen);
    if (accumulated >= amount + feeWithChange + dustThreshold) {
      return { changeAmount: accumulated - amount - feeWithChange, fee: feeWithChange, selected };
    }

    const feeNoChange = calculateDecredFee(selected.length, 1, rate, memoScriptLen);
    if (accumulated >= amount + feeNoChange) {
      fee = accumulated - amount;
      changeAmount = 0;
      return { changeAmount, fee, selected };
    }
  }

  throw new SwapKitError("toolbox_utxo_insufficient_balance", { assetValue, sender });
}

export async function createDecredToolbox(
  toolboxParams:
    | { signer?: DecredSigner; apiUrls?: readonly string[] }
    | { phrase?: string; derivationPath?: DerivationPathArray; index?: number; apiUrls?: readonly string[] } = {},
) {
  const api = toolboxParams.apiUrls ? createDecredUtxoApi(toolboxParams.apiUrls) : getUtxoApi(Chain.Decred);

  const signer = await match(toolboxParams)
    .with({ signer: P.not(P.nullish) }, ({ signer }) => Promise.resolve(signer))
    .with({ phrase: P.string }, ({ phrase, derivationPath, index = 0 }) => {
      const basePath = derivationPath || NetworkDerivationPath[Chain.Decred] || [44, 42, 0, 0, 0];
      const updatedPath = updateDerivationPath(basePath, { index });
      return createDecredSignerFromPhrase({ derivationPath: derivationPathToString(updatedPath), phrase });
    })
    .otherwise(() => Promise.resolve(undefined));

  const dustThreshold = getDustThreshold(Chain.Decred);

  async function getFeeRates() {
    const suggested = await api.getSuggestedTxFee();
    return {
      [FeeOption.Average]: suggested,
      [FeeOption.Fast]: suggested,
      [FeeOption.Fastest]: Math.max(Math.ceil(suggested * 1.5), suggested + 5),
    };
  }

  async function createTransaction(buildTxParams: UTXOBuildTxParams) {
    const { assetValue, recipient, memo, feeRate, sender } = buildTxParams;
    if (!isValidAddress(recipient, dcrMainnet)) {
      throw new SwapKitError("toolbox_utxo_invalid_address", { address: recipient });
    }
    if (!isValidAddress(sender, dcrMainnet)) {
      throw new SwapKitError("toolbox_utxo_invalid_address", { address: sender });
    }

    const amount = Number(assetValue.getBaseValue("string"));
    if (!Number.isInteger(amount) || amount < dustThreshold) {
      throw new SwapKitError("toolbox_utxo_invalid_params", {
        error: `Amount ${amount} atoms is below Decred dust threshold (${dustThreshold})`,
      });
    }

    const memoScript = memo ? compileDecredMemo(memo) : null;
    const rate = Math.max(10, Math.ceil(feeRate));

    const utxos = await api.getUtxos({ address: sender, fetchTxHex: false });
    if (utxos.length === 0) {
      throw new SwapKitError("toolbox_utxo_insufficient_balance", { assetValue, sender });
    }

    const { selected, fee, changeAmount } = selectDecredUtxos({
      amount,
      assetValue,
      dustThreshold,
      memoScriptLen: memoScript ? memoScript.length : 0,
      rate,
      sender,
      utxos,
    });

    const tx = new Transaction();
    for (const utxo of selected) {
      tx.addInput(outPointFromTxid(utxo.hash, utxo.index, TxTree.Regular), { valueIn: BigInt(utxo.value) });
    }

    const outputs: TargetOutput[] = [{ address: recipient, value: amount }];
    tx.addOutput(BigInt(amount), addressToScript(recipient, dcrMainnet), 0);

    if (changeAmount >= dustThreshold) {
      outputs.push({ address: sender, value: changeAmount });
      tx.addOutput(BigInt(changeAmount), addressToScript(sender, dcrMainnet), 0);
    }

    if (memoScript) {
      outputs.push({ script: Buffer.from(memoScript), value: 0 });
      tx.addOutput(0n, memoScript, 0);
    }

    return { fee, inputs: selected, outputs, sender, tx, utxos };
  }

  async function transfer({ recipient, assetValue, feeOptionKey = FeeOption.Fast, ...rest }: UTXOTransferParams) {
    const from = await signer?.getAddress();
    if (!(signer && from)) {
      throw new SwapKitError("toolbox_utxo_no_signer");
    }

    const feeRate = rest.feeRate || (await getFeeRates())[feeOptionKey];
    const unsigned = await createTransaction({ ...rest, assetValue, feeRate, recipient, sender: from });
    const signedHex = await signer.signTransaction(unsigned);
    return api.broadcastTx(signedHex);
  }

  async function estimateTransactionFee({
    feeOptionKey = FeeOption.Fast,
    feeRate,
    memo,
    sender,
  }: {
    feeOptionKey?: FeeOption;
    feeRate?: number;
    memo?: string;
    sender?: string;
  }) {
    const rate = feeRate ? Math.ceil(feeRate) : (await getFeeRates())[feeOptionKey];
    const memoLen = memo ? compileDecredMemo(memo).length : 0;
    const utxoCount = sender ? Math.max(1, (await api.getUtxos({ address: sender, fetchTxHex: false })).length) : 1;
    const feeAtoms = calculateDecredFee(utxoCount, 2, rate, memoLen);
    return AssetValue.from({ chain: Chain.Decred, fromBaseDecimal: 8, value: feeAtoms });
  }

  async function estimateMaxSendableAmount({
    from,
    memo,
    feeRate,
    feeOptionKey = FeeOption.Fast,
  }: {
    from: string;
    memo?: string;
    feeRate?: number;
    feeOptionKey?: FeeOption;
  }) {
    const utxos = await api.getUtxos({ address: from, fetchTxHex: false });
    if (utxos.length === 0) return AssetValue.from({ chain: Chain.Decred });
    const rate = feeRate ? Math.ceil(feeRate) : (await getFeeRates())[feeOptionKey];
    const memoLen = memo ? compileDecredMemo(memo).length : 0;
    const total = utxos.reduce((sum, u) => sum + u.value, 0);
    const fee = calculateDecredFee(utxos.length, 1, rate, memoLen);
    const maxAtoms = Math.max(0, total - fee);
    return AssetValue.from({ chain: Chain.Decred, fromBaseDecimal: 8, value: maxAtoms });
  }

  function createKeysForPath({
    phrase,
    derivationPath = "m/44'/42'/0'/0/0",
  }: {
    phrase: string;
    derivationPath?: string;
  }) {
    const child = deriveDecredKey(phrase, derivationPath);
    const privateKey = child.privateKeyBytes();
    const publicKey = child.publicKey();
    return { address: child.address(), privateKey, publicKey, toWIF: () => encodeWif(privateKey, dcrMainnet) };
  }

  function getPrivateKeyFromMnemonic({
    phrase,
    derivationPath = "m/44'/42'/0'/0/0",
  }: {
    phrase: string;
    derivationPath?: string;
  }) {
    return createKeysForPath({ derivationPath, phrase }).toWIF();
  }

  async function getDecredBalance(address: string) {
    const balanceAtoms = await api.getBalance(address);
    return [AssetValue.from({ chain: Chain.Decred, fromBaseDecimal: 8, value: balanceAtoms })];
  }

  return {
    broadcastTx: (txHex: string) => api.broadcastTx(txHex),
    createKeysForPath,
    createTransaction,
    estimateMaxSendableAmount,
    estimateTransactionFee,
    getAddress: () => Promise.resolve(signer?.getAddress()),
    getBalance: getDecredBalance,
    getFeeRates,
    getPrivateKeyFromMnemonic,
    transfer,
    validateAddress: validateDecredAddress,
  };
}
