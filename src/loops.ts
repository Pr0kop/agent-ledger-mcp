import { transcriptsOf, type Session, type Transcript } from './ledger.js';
import { priceResponse, type PricingTable } from './pricing.js';

export interface CallRecord {
  pos: number;
  name: string;
  fp: string;
  isError: boolean;
  errorFp: string | null;
  costShareNano: number | null; // null: not added to wasted cost
  costComplete: boolean; // false: the share is missing or a lower bound
  unpricedKey: string | null;
}
export type LoopRule = 'R1' | 'R2' | 'R3';
export interface LoopFinding {
  rule: LoopRule;
  tool: string;
  fingerprint: string | null;
  count: number;
  first: number;
  last: number;
  transcript: string;
  wastedNano: number;
  wastedComplete: boolean;
  unpriced: string[];
}
export interface LoopOptions {
  minRepeats: number;
  window: number;
}

export const DEFAULT_LOOP_OPTIONS: LoopOptions = { minRepeats: 3, window: 15 };
export const R3_MIN_RUN = 4;

/** Tool calls of one transcript in order, each with its share of the owning response's cost. */
export function callSequence(t: Transcript, table: PricingTable): CallRecord[] {
  const resultById = new Map(t.summary.toolResults.map((r) => [r.toolUseId, r]));
  const out: CallRecord[] = [];
  let pos = 0;
  for (const r of t.owned) {
    if (r.toolCalls.length === 0) continue;
    const cost = priceResponse(r, table);
    // Unpriced web search would make the share too low: such a call is left out like an unpriced one.
    const share = cost.nano === null || cost.unpricedWebSearch > 0 ? null : cost.nano / r.toolCalls.length;
    const complete = share !== null && r.usageGaps.length === 0;
    for (const call of r.toolCalls) {
      // An invalid tool_use id is stored as '' and never matches a result.
      const res = call.toolUseId === '' ? undefined : resultById.get(call.toolUseId);
      out.push({
        pos: pos++,
        name: call.name,
        fp: call.fingerprint,
        isError: res?.isError ?? false,
        errorFp: res?.errorFingerprint ?? null,
        costShareNano: share,
        costComplete: complete,
        unpricedKey: cost.unpricedKey,
      });
    }
  }
  return out;
}

function finish(
  rule: LoopRule,
  fingerprint: string | null,
  members: CallRecord[],
  transcript: string,
): LoopFinding {
  const [firstCall] = members;
  const later = members.slice(1);
  let wastedNano = 0;
  let wastedComplete = true;
  const unpriced = new Set<string>();
  for (const c of later) {
    if (c.costShareNano !== null) wastedNano += c.costShareNano;
    if (!c.costComplete) wastedComplete = false;
    if (c.unpricedKey !== null) unpriced.add(c.unpricedKey);
  }
  return {
    rule,
    tool: firstCall?.name ?? '',
    fingerprint,
    count: members.length,
    first: firstCall?.pos ?? 0,
    last: members[members.length - 1]?.pos ?? 0,
    transcript,
    wastedNano,
    wastedComplete,
    unpriced: [...unpriced].sort(),
  };
}

export function detectLoops(calls: CallRecord[], o: LoopOptions, transcript: string): LoopFinding[] {
  const claimed = new Set<number>();
  const findings: LoopFinding[] = [];
  const byPos = new Map(calls.map((c) => [c.pos, c]));

  const cluster = (rule: 'R1' | 'R2', keyOf: (c: CallRecord) => string | null): void => {
    const groups = new Map<string, number[]>();
    for (const c of calls) {
      if (claimed.has(c.pos)) continue;
      const key = keyOf(c);
      if (key === null) continue;
      const list = groups.get(key);
      if (list === undefined) groups.set(key, [c.pos]);
      else list.push(c.pos);
    }
    for (const [key, p] of groups) {
      let i = 0;
      while (i < p.length) {
        let j = i;
        while (j + 1 < p.length && p[j + 1]! <= p[i]! + o.window - 1) j++;
        if (j - i + 1 >= o.minRepeats) {
          let k = j;
          while (k + 1 < p.length && p[k + 1]! - p[k]! < o.window) k++;
          const members = p.slice(i, k + 1).map((pos) => byPos.get(pos)!);
          for (const m of members) claimed.add(m.pos);
          findings.push(finish(rule, key, members, transcript));
          i = k + 1;
        } else {
          i++;
        }
      }
    }
  };

  cluster('R1', (c) => c.fp);

  let run: CallRecord[] = [];
  const endRun = (): void => {
    if (run.length >= R3_MIN_RUN) {
      for (const m of run) claimed.add(m.pos);
      findings.push(finish('R3', null, run, transcript));
    }
    run = [];
  };
  for (const c of calls) {
    const failing = c.isError && !claimed.has(c.pos);
    if (!failing) {
      endRun();
    } else {
      if (run.length > 0 && run[0]!.name !== c.name) endRun();
      run.push(c);
    }
  }
  endRun();

  cluster('R2', (c) => (c.isError ? c.errorFp : null));

  return findings.sort((a, b) => a.first - b.first);
}

export function sessionFindings(
  s: Session,
  o: LoopOptions & { includeSubagents: boolean },
  table: PricingTable,
): LoopFinding[] {
  return transcriptsOf(s, o.includeSubagents).flatMap((t) =>
    detectLoops(callSequence(t, table), o, t.kind === 'main' ? 'main' : (t.agentId ?? '')),
  );
}
