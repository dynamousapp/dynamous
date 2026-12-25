"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Abi, Address } from "viem";
import { useConfig, useConnection, usePublicClient, useWriteContract } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import { chainNow } from "./chainTime";

export type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };

const DEADLINE_SECONDS = 600n;

/** Sends a transaction with a 30% gas margin, waits for the block, and reports the result. */
export function useTx() {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const config = useConfig();
  const publicClient = usePublicClient();
  const queryClient = useQueryClient();
  const { address } = useConnection();
  const { writeContractAsync } = useWriteContract();

  /**
   * @param request The call, or a function that builds it from a deadline ten minutes ahead.
   * The deadline follows chain time, which on a local network can differ from the wall clock.
   */
  async function run(label: string, request: Call | ((deadline: bigint) => Call), done: string): Promise<boolean> {
    setBusy(label);
    setMessage(null);
    try {
      const call =
        typeof request === "function" ? request((await chainNow(publicClient!)) + DEADLINE_SECONDS) : request;
      // The hook's gas use depends on block time, so the estimate gets a margin to avoid running out.
      const estimate = await publicClient!.estimateContractGas({ ...call, account: address });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const hash = await writeContractAsync({ ...call, gas: (estimate * 13n) / 10n } as any);
      const receipt = await waitForTransactionReceipt(config, { hash });
      await queryClient.invalidateQueries();
      if (receipt.status !== "success") throw new Error("The transaction was mined but reverted.");
      setMessage({ ok: true, text: done });
      return true;
    } catch (error) {
      setMessage({ ok: false, text: error instanceof Error ? error.message.split("\n")[0] : "Transaction failed" });
      return false;
    } finally {
      setBusy(null);
    }
  }

  return { busy, message, run };
}
