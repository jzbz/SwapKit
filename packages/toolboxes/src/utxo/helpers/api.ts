import { networks as zcashNetworks } from "@bitgo/utxo-lib";
import { Chain, getRPCUrl, RequestClient, SKConfig, SwapKitError, type UTXOChain, warnOnce } from "@swapkit/helpers";
import { networks } from "bitcoinjs-lib";
// @ts-expect-error
import coininfo from "coininfo";
import { uniqid } from "../../utils";

type BlockchairParams<T> = T & { chain: Chain; apiKey?: string };
type BlockchairFetchUnspentUtxoParams = BlockchairParams<{
  offset?: number;
  limit?: number;
  address: string;
  targetValue?: number;
  accumulativeValue?: number;
}>;

async function broadcastUTXOTx({ chain, txHash }: { chain: Chain; txHash: string }) {
  // Use Blockchair's push transaction endpoint (no API key needed)
  const url = `${baseUrl(chain)}/push/transaction`;
  const body = JSON.stringify({ data: txHash });

  try {
    const response = await RequestClient.post<{
      data: { transaction_hash: string } | null;
      context: { code: number; error?: string };
    }>(url, { body, headers: { "Content-Type": "application/json" } });

    if (response.context.code !== 200) {
      throw new SwapKitError("toolbox_utxo_broadcast_failed", {
        error: response.context.error || "Transaction broadcast failed",
      });
    }

    return response.data?.transaction_hash || txHash;
  } catch (error) {
    // Fallback to RPC if Blockchair fails
    const rpcUrl = await getRPCUrl(chain);
    if (rpcUrl) {
      const rpcBody = JSON.stringify({ id: uniqid(), jsonrpc: "2.0", method: "sendrawtransaction", params: [txHash] });

      const rpcResponse = await RequestClient.post<{
        id: string;
        result: string;
        error: { message: string; code?: number } | null;
      }>(rpcUrl, { body: rpcBody, headers: { "Content-Type": "application/json" } });

      if (rpcResponse.error) {
        throw new SwapKitError("toolbox_utxo_broadcast_failed", { error: rpcResponse.error?.message });
      }

      if (rpcResponse.result.includes('"code":-26')) {
        throw new SwapKitError("toolbox_utxo_invalid_transaction", { error: "Transaction amount was too low" });
      }

      return rpcResponse.result;
    }

    throw error;
  }
}

function baseUrl(chain: Chain) {
  return `https://api.blockchair.com/${mapChainToBlockchairChain(chain)}`;
}

function getDefaultTxFeeByChain(chain: Chain) {
  switch (chain) {
    case Chain.Bitcoin:
      return 5;
    case Chain.Dogecoin:
      return 10000;
    case Chain.Litecoin:
      return 1;
    case Chain.Zcash:
      return 1;
    case Chain.Decred:
      return 10;
    default:
      return 2;
  }
}

function mapChainToBlockchairChain(chain: Chain) {
  switch (chain) {
    case Chain.BitcoinCash:
      return "bitcoin-cash";
    case Chain.Litecoin:
      return "litecoin";
    case Chain.Dash:
      return "dash";
    case Chain.Dogecoin:
      return "dogecoin";
    case Chain.Zcash:
      return "zcash";
    case Chain.Polkadot:
      return "polkadot";
    default:
      return "bitcoin";
  }
}

async function getSuggestedTxFee(chain: Chain) {
  try {
    //Use Bitgo API for fee estimation
    //Refer: https://app.bitgo.com/docs/#operation/v2.tx.getfeeestimate
    const { feePerKb } = await RequestClient.get<{
      feePerKb: number;
      cpfpFeePerKb: number;
      numBlocks: number;
      feeByBlockTarget: { 1: number; 3: number };
    }>(`https://app.bitgo.com/api/v2/${chain.toLowerCase()}/tx/fee`);
    const suggestedFee = feePerKb / 1000;

    return Math.max(suggestedFee, getDefaultTxFeeByChain(chain));
  } catch {
    return getDefaultTxFeeByChain(chain);
  }
}

async function blockchairRequest<T>(url: string, apiKey?: string): Promise<T> {
  const response = await RequestClient.get<BlockchairResponse<T>>(
    `${url}${apiKey ? `${url.includes("?") ? "&" : "?"}key=${apiKey}` : ""}`,
  );

  if (!response || response.context.code !== 200)
    throw new SwapKitError("toolbox_utxo_api_error", { error: `Failed to query ${url}` });

  return response.data as T;
}

async function getAddressData({ address, chain, apiKey }: BlockchairParams<{ address?: string }>) {
  if (!address) throw new SwapKitError("toolbox_utxo_invalid_params", { error: "Address is required" });

  try {
    const response = await blockchairRequest<BlockchairAddressResponse>(
      `${baseUrl(chain)}/dashboards/address/${address}?transaction_details=true`,
      apiKey,
    );

    return response[address];
  } catch {
    return { address: { balance: 0, transaction_count: 0 }, utxo: [] };
  }
}

async function getUnconfirmedBalance({ address, chain, apiKey }: BlockchairParams<{ address?: string }>) {
  const response = await getAddressData({ address, apiKey, chain });

  return response?.address.balance || 0;
}

async function getRawTx({ chain, apiKey, txHash }: BlockchairParams<{ txHash?: string }>) {
  if (!txHash) throw new SwapKitError("toolbox_utxo_invalid_params", { error: "TxHash is required" });

  try {
    const rawTxResponse = await blockchairRequest<BlockchairRawTransactionResponse>(
      `${baseUrl(chain)}/raw/transaction/${txHash}`,
      apiKey,
    );
    return rawTxResponse?.[txHash]?.raw_transaction || "";
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Failed to fetch raw transaction: ${errorMessage}`);
    return "";
  }
}

async function fetchUtxosBatch({ chain, address, apiKey, offset = 0, limit = 30 }: BlockchairFetchUnspentUtxoParams) {
  // Only fetch the fields we need to reduce payload size
  const fields = "is_spent,transaction_hash,index,value,script_hex,block_id,spending_signature_hex";

  const response = await blockchairRequest<BlockchairOutputsResponse[]>(
    // TODO - remove max value limit once we updated bitcoinjs-lib to support larger values
    `${baseUrl(chain)}/outputs?q=recipient(${address}),is_spent(false),value(..2000000000000000)&s=value(desc)&fields=${fields}&limit=${limit}&offset=${offset}`,
    apiKey,
  );

  const txs = response.map(
    ({ is_spent, script_hex, block_id, transaction_hash, index, value, spending_signature_hex }) => ({
      hash: transaction_hash,
      index,
      is_confirmed: block_id !== -1,
      is_spent,
      script_hex,
      txHex: spending_signature_hex,
      value,
    }),
  );

  return txs;
}

function getTxsValue(txs: Awaited<ReturnType<typeof fetchUtxosBatch>>) {
  return txs.reduce((total, tx) => total + tx.value, 0);
}

function pickMostValuableTxs(
  txs: Awaited<ReturnType<typeof fetchUtxosBatch>>,
  targetValue?: number,
): Awaited<ReturnType<typeof fetchUtxosBatch>> {
  const sortedTxs = [...txs].sort((a, b) => b.value - a.value);

  if (targetValue) {
    const result = [];
    let accumulated = 0;

    for (const utxo of sortedTxs) {
      result.push(utxo);
      accumulated += utxo.value;
      if (accumulated >= targetValue) break;
    }

    return result;
  }

  return sortedTxs;
}

async function getUnspentUtxos({
  chain,
  address,
  apiKey,
  targetValue,
  accumulativeValue = 0,
  offset = 0,
  limit = 30,
}: BlockchairFetchUnspentUtxoParams): Promise<Awaited<ReturnType<typeof fetchUtxosBatch>>> {
  if (!address) throw new SwapKitError("toolbox_utxo_invalid_params", { error: "Address is required" });

  try {
    const utxos = await fetchUtxosBatch({ address, apiKey, chain, limit, offset, targetValue });
    const utxosCount = utxos.length;
    const isComplete = utxosCount < limit;

    const unspentUtxos = utxos.filter(({ is_spent }) => !is_spent);

    const unspentUtxosValue = getTxsValue(unspentUtxos);
    const totalCurrentValue = accumulativeValue + unspentUtxosValue;

    const limitReached = targetValue && totalCurrentValue >= targetValue;

    if (isComplete || limitReached) {
      return pickMostValuableTxs(unspentUtxos, targetValue);
    }

    const nextBatch = await getUnspentUtxos({
      accumulativeValue: totalCurrentValue,
      address,
      apiKey,
      chain,
      limit,
      offset: offset + limit,
      targetValue,
    });

    const allUtxos = [...unspentUtxos, ...nextBatch];

    return pickMostValuableTxs(allUtxos, targetValue);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Failed to fetch unspent UTXOs: ${errorMessage}`);
    return [];
  }
}

async function getUtxos({
  address,
  chain,
  apiKey,
  fetchTxHex = true,
  targetValue,
}: BlockchairParams<{ address: string; fetchTxHex?: boolean; targetValue?: number }>) {
  const utxos = await getUnspentUtxos({ address, apiKey, chain, targetValue });

  const results = [];

  for (const { hash, index, script_hex, value } of utxos) {
    let txHex: string | undefined;
    if (fetchTxHex) {
      txHex = await getRawTx({ apiKey, chain, txHash: hash });
    }
    results.push({
      address,
      hash,
      index,
      txHex,
      value,
      witnessUtxo: { script: Buffer.from(script_hex, "hex"), value },
    });
  }
  return results;
}

const DECRED_INSIGHT_URLS = ["https://data.dcr.pw", "https://dcrdata.org"] as const;

type DecredInsightAddr = {
  balance?: number;
  balanceSat?: number;
  unconfirmedBalance?: number;
  unconfirmedBalanceSat?: number;
  txApperances?: number;
};

type DecredInsightUtxo = {
  txid: string;
  vout: number;
  scriptPubKey?: string;
  amount?: number;
  atoms?: number;
  satoshis?: number;
  height?: number;
  confirmations?: number;
};

async function decredInsightRequest<T>(
  path: string,
  method: "get" | "post" = "get",
  body?: string,
  urls: readonly string[] = DECRED_INSIGHT_URLS,
): Promise<T> {
  let lastError: unknown;
  for (const base of urls) {
    const url = `${base.replace(/\/+$/, "")}${path}`;
    try {
      if (method === "post") {
        return await RequestClient.post<T>(url, { body, headers: { "Content-Type": "application/json" } });
      }
      return await RequestClient.get<T>(url);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new SwapKitError("toolbox_utxo_api_error", { error: `All Decred Insight endpoints failed for ${path}` });
}

export function createDecredUtxoApi(urls: readonly string[] = DECRED_INSIGHT_URLS) {
  async function getDecredUtxos({
    address,
    targetValue,
  }: {
    address: string;
    fetchTxHex?: boolean;
    targetValue?: number;
  }) {
    if (!address) throw new SwapKitError("toolbox_utxo_invalid_params", { error: "Address is required" });
    const items = await decredInsightRequest<DecredInsightUtxo[]>(
      `/insight/api/addr/${encodeURIComponent(address)}/utxo`,
      "get",
      undefined,
      urls,
    );
    if (!Array.isArray(items)) return [];

    const mapped = items
      .map((item) => {
        const value =
          typeof item.atoms === "number"
            ? Math.round(item.atoms)
            : typeof item.satoshis === "number"
              ? Math.round(item.satoshis)
              : Math.round((item.amount || 0) * 1e8);
        return {
          address,
          hash: item.txid,
          index: item.vout,
          txHex: undefined as string | undefined,
          value,
          witnessUtxo: { script: Buffer.from(item.scriptPubKey || "", "hex"), value },
        };
      })
      .filter((u) => Boolean(u.hash) && Number.isInteger(u.index) && u.value > 0)
      .sort((a, b) => b.value - a.value);

    if (targetValue) {
      const selected = [];
      let sum = 0;
      for (const utxo of mapped) {
        selected.push(utxo);
        sum += utxo.value;
        if (sum >= targetValue) break;
      }
      return selected;
    }
    return mapped;
  }

  return {
    broadcastTx: async (txHash: string) => {
      const resp = await decredInsightRequest<{ txid?: string }>(
        "/insight/api/tx/send",
        "post",
        JSON.stringify({ rawtx: txHash }),
        urls,
      );
      if (!resp?.txid) {
        throw new SwapKitError("toolbox_utxo_broadcast_failed", { error: "Decred broadcast response missing txid" });
      }
      return resp.txid;
    },
    getAddressData: async (address: string) => {
      const [addrInfo, utxos] = await Promise.all([
        decredInsightRequest<DecredInsightAddr>(
          `/insight/api/addr/${encodeURIComponent(address)}`,
          "get",
          undefined,
          urls,
        ),
        getDecredUtxos({ address, fetchTxHex: false }),
      ]);
      const balance =
        (typeof addrInfo.balanceSat === "number"
          ? Math.round(addrInfo.balanceSat)
          : Math.round((addrInfo.balance || 0) * 1e8)) +
        (typeof addrInfo.unconfirmedBalanceSat === "number"
          ? Math.round(addrInfo.unconfirmedBalanceSat)
          : Math.round((addrInfo.unconfirmedBalance || 0) * 1e8));
      return {
        address: { balance, transaction_count: addrInfo.txApperances || 0 },
        utxo: utxos.map((u) => ({ block_id: 1, index: u.index, transaction_hash: u.hash, value: u.value })),
      } as unknown as BlockchairAddressResponse[string];
    },
    getBalance: async (address: string) => {
      const addrInfo = await decredInsightRequest<DecredInsightAddr>(
        `/insight/api/addr/${encodeURIComponent(address)}`,
        "get",
        undefined,
        urls,
      );
      const confirmed =
        typeof addrInfo.balanceSat === "number"
          ? Math.round(addrInfo.balanceSat)
          : Math.round((addrInfo.balance || 0) * 1e8);
      const unconfirmed =
        typeof addrInfo.unconfirmedBalanceSat === "number"
          ? Math.round(addrInfo.unconfirmedBalanceSat)
          : Math.round((addrInfo.unconfirmedBalance || 0) * 1e8);
      return confirmed + unconfirmed;
    },
    getRawTx: async (txHash: string) => {
      const resp = await decredInsightRequest<{ rawtx?: string }>(
        `/insight/api/rawtx/${encodeURIComponent(txHash)}`,
        "get",
        undefined,
        urls,
      );
      return resp?.rawtx || "";
    },
    getSuggestedTxFee: async () => {
      try {
        const resp = await decredInsightRequest<Record<string, number>>(
          "/insight/api/utils/estimatefee?nbBlocks=6",
          "get",
          undefined,
          urls,
        );
        const rawDcrPerKb = resp?.["6"] ?? resp?.["2"] ?? Object.values(resp || {})[0];
        if (typeof rawDcrPerKb === "number" && Number.isFinite(rawDcrPerKb) && rawDcrPerKb > 0) {
          return Math.max(10, Math.ceil((rawDcrPerKb * 1e8) / 1000));
        }
        return 10;
      } catch {
        return 10;
      }
    },
    getUtxos: getDecredUtxos,
  };
}

export function getUtxoApi(chain: UTXOChain) {
  if (chain === Chain.Decred) {
    return createDecredUtxoApi();
  }

  const apiKey = SKConfig.get("apiKeys").blockchair || "";

  warnOnce({
    condition: !apiKey,
    id: "no_blockchair_api_key_warning",
    warning: "No Blockchair API key found. Functionality will be limited.",
  });

  return {
    broadcastTx: (txHash: string) => broadcastUTXOTx({ chain, txHash }),
    getAddressData: (address: string) => getAddressData({ address, apiKey, chain }),
    getBalance: (address: string) => getUnconfirmedBalance({ address, apiKey, chain }),
    getRawTx: (txHash: string) => getRawTx({ apiKey, chain, txHash }),
    getSuggestedTxFee: () => getSuggestedTxFee(chain),
    getUtxos: (params: { address: string; fetchTxHex?: boolean; targetValue?: number }) =>
      getUtxos({ ...params, apiKey, chain }),
  };
}

/**
 * "Factory" to ensure typing for custom UTXO APIs
 */
export function createCustomUtxoApi(methods: ReturnType<typeof getUtxoApi>) {
  return methods;
}

export function getUtxoNetwork() {
  return function getNetwork(chain: Chain) {
    switch (chain) {
      case Chain.Bitcoin:
        return networks.bitcoin;
      case Chain.BitcoinCash:
        return coininfo.bitcoincash.main.toBitcoinJS();
      case Chain.Dash:
        return coininfo.dash.main.toBitcoinJS();
      case Chain.Litecoin:
        return coininfo.litecoin.main.toBitcoinJS();

      case Chain.Dogecoin: {
        const bip32 = { private: 0x04358394, public: 0x043587cf };
        const test = coininfo.dogecoin.test;
        test.versions.bip32 = bip32;
        return coininfo.dogecoin.main.toBitcoinJS();
      }

      case Chain.Zcash: {
        return zcashNetworks.zcash;
      }

      default:
        throw new SwapKitError("toolbox_utxo_not_supported", { chain });
    }
  };
}

interface BlockchairVin {
  txid: string;
  vout: number;
  scriptSig: { asm: string; hex: string };
  sequence: number;
}

interface BlockchairVout {
  value: number;
  n: number;
  scriptPubKey: { asm: string; hex: string; address: string; type: string; addresses: string[]; reqSigs: number };
}

interface BlockchairTransaction {
  block_id: number;
  hash: string;
  time: string;
  balance_change: number;
}

interface BlockchairUtxo {
  block_id: number;
  transaction_hash: string;
  index: number;
  value: number;
}

interface BlockchairAddressCoreData {
  type: string;
  script_hex: string;
  balance: number;
  balance_usd: number;
  received: number;
  received_usd: number;
  spent: number;
  spent_usd: number;
  output_count: number;
  unspent_output_count: number;
  first_seen_receiving: string;
  last_seen_receiving: string;
  first_seen_spending: null | string;
  last_seen_spending: null | string;
  transaction_count: number;
  scripthash_type: null | string;
}

interface BlockchairInputOutputCommonData {
  block_id: number;
  transaction_id: number;
  index: number;
  transaction_hash: string;
  date: string;
  time: string;
  value: number;
  value_usd: number;
  recipient: string;
  type: string;
  script_hex: string;
  is_from_coinbase: boolean;
  is_spendable: boolean | null;
  is_spent: boolean;
  lifespan: number | null;
  cdd: number | null;
}

interface BlockchairSpendingBlockData {
  spending_block_id: number | null;
  spending_transaction_id: number | null;
  spending_index: number | null;
  spending_transaction_hash: string | null;
  spending_date: string | null;
  spending_time: string | null;
  spending_value_usd: number | null;
  spending_sequence: number | null;
  spending_signature_hex: string | null;
  spending_witness: string | null;
}

interface BlockchairAddressResponse {
  [key: string]: { address: BlockchairAddressCoreData; transactions: BlockchairTransaction[]; utxo: BlockchairUtxo[] };
}

interface BlockchairOutputsResponse extends BlockchairSpendingBlockData, BlockchairInputOutputCommonData {}

interface BlockchairRawTransactionResponse {
  [key: string]: {
    raw_transaction: string;
    decoded_raw_transaction: {
      txid: string;
      hash: string;
      version: number;
      size: number;
      vsize: number;
      weight: number;
      locktime: number;
      vin: BlockchairVin[];
      vout: BlockchairVout[];
    };
  };
}

interface BlockchairResponse<T> {
  data: T;
  context: {
    code: number;
    source: string;
    results: number;
    state: number;
    market_price_usd: number;
    cache: { live: boolean; duration: number; since: string; until: string; time: any };
    api: {
      version: string;
      last_major_update: string;
      next_major_update: null | string;
      documentation: string;
      notice: string;
    };
    servers: string;
    time: number;
    render_time: number;
    full_time: number;
    request_cost: number;
  };
}
