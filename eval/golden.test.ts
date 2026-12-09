import { readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GoldenCase } from './case.js';
import { startHarness, type Harness } from './harness.js';

const CASES_DIR = new URL('./cases/', import.meta.url);
const files = readdirSync(CASES_DIR)
  .filter((name) => name.endsWith('.case.ts'))
  .sort();
const cases: GoldenCase[] = [];
for (const file of files) {
  const mod = (await import(new URL(file, CASES_DIR).href)) as { default: GoldenCase };
  cases.push(mod.default);
}

it('loads every golden case file once, with distinct names, and every call has an expectation', () => {
  // A case file that goes missing or is not picked up changes this count.
  expect(files.length).toBe(11);
  expect(new Set(cases.map((c) => c.name)).size).toBe(files.length);
  for (const c of cases) {
    for (const [index, call] of c.calls.entries()) {
      const expectations = [call.expect, call.expectError].filter((e) => e !== undefined).length;
      expect(expectations, `${c.name}: ${call.tool} #${index} has exactly one of expect and expectError`).toBe(1);
    }
  }
});

for (const c of cases) {
  describe(c.name, () => {
    let h: Harness | undefined;

    beforeAll(async () => {
      h = await startHarness(c.fixture, { labels: c.labels, sessionIdEnv: c.sessionIdEnv ?? null });
    });

    afterAll(async () => {
      await h?.close();
    });

    c.calls.forEach((call, index) => {
      it(`${c.name}: ${call.tool} #${index}`, async () => {
        if (h === undefined) throw new Error('harness did not start');
        const res = await h.call(call.tool, call.args);
        if (call.expectError !== undefined) {
          expect(res.isError).toBe(true);
          expect(res.text).toBe(call.expectError);
          return;
        }
        expect(res.isError).toBe(false);
        if (call.expect !== undefined) expect(res.structured).toMatchObject(call.expect);
        const json = JSON.stringify(res.structured);
        for (const [i, needle] of (call.absent ?? []).entries()) {
          expect(json.includes(needle), `absent[${i}] occurs in the result`).toBe(false);
        }
      });
    });
  });
}
