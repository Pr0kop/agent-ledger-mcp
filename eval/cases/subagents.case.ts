import { defineCase } from '../case.js';
import { subagentsFixture } from '../fixtures.js';

// Eval table, USD per million tokens: claude-opus-5-5 input 4, output 20, cache_read 0.2, cache_write_1h 8;
// claude-sonnet-5-5 input 2, output 10, cache_write_5m 2.5. Sums in millionths of a USD:
//   main r1 opus {1000,200}:                1000*4 + 200*20 = 8000
//   main r2 opus {500,100,cache_read 10000}: 500*4 + 100*20 + 10000*0.2 = 6000
//   main <synthetic>:                       skipped
//   explore01 sonnet {2000,400,5m 4000}:    2000*2 + 400*10 + 4000*2.5 = 18000
//   gp02 opus {1000,100,1h 1000}:           1000*4 + 100*20 + 1000*8 = 14000
//   session: 8000 + 6000 + 18000 + 14000 = 46000; reported totalCostUSD 0.047 = 47000
export default defineCase({
  name: 'subagents',
  fixture: subagentsFixture,
  calls: [
    {
      tool: 'session_cost',
      args: { session_id: 'subag1' },
      expect: {
        // 46000 -> 0.046
        cost_usd: 0.046,
        cost_complete: true,
        unpriced_models: [],
        tokens: {
          // 1000 + 500 + 2000 + 1000 = 4500
          input: 4500,
          // 200 + 100 + 400 + 100 = 800
          output: 800,
          cache_read: 10000,
          cache_write_5m: 4000,
          cache_write_1h: 1000,
        },
        models: [
          // 8000 + 6000 + 14000 = 28000 -> 0.028
          { model: 'claude-opus-5-5', responses: 3, cost_usd: 0.028 },
          // 18000 -> 0.018
          { model: 'claude-sonnet-5-5', responses: 1, cost_usd: 0.018 },
        ],
        // 8000 + 6000 = 14000 -> 0.014; 14000 / 46000 = 0.30434... -> 0.3043
        main: { responses: 2, cost_usd: 0.014, share: 0.3043 },
        subagents: [
          // 18000 -> 0.018; 18000 / 46000 = 0.39130... -> 0.3913
          {
            agent_id: 'agent-explore01',
            agent_type: 'Explore',
            model: 'claude-sonnet-5-5',
            spawn_depth: 1,
            responses: 1,
            cost_usd: 0.018,
            share: 0.3913,
          },
          // 14000 -> 0.014; 14000 / 46000 = 0.30434... -> 0.3043
          {
            agent_id: 'agent-gp02',
            agent_type: 'general-purpose',
            model: 'claude-opus-5-5',
            spawn_depth: 2,
            responses: 1,
            cost_usd: 0.014,
            share: 0.3043,
          },
        ],
        // 2 subagents, below the 20 listed
        subagents_other: null,
        cache: {
          // 10000 / (4500 + 10000 + 4000 + 1000) = 10000 / 19500 = 0.51282... -> 0.5128
          hit_rate: 0.5128,
          // 4000*2.5 + 1000*8 = 18000 -> 0.018
          write_cost_usd: 0.018,
          // 18000 / 46000 = 0.39130... -> 0.3913
          write_cost_share: 0.3913,
          write_5m_tokens: 4000,
          write_1h_tokens: 1000,
        },
        top_tools: [
          // main Read(x) and gp02 Read(x) with error: 2 calls, 1 error
          { name: 'Read', calls: 2, errors: 1 },
          // ties on 1 call sorted by name
          { name: 'Grep', calls: 1, errors: 0 },
          { name: 'Task', calls: 1, errors: 0 },
        ],
        compactions: 1,
        // (60000 + 30000) ms = 1.5 minutes
        active_minutes: 1.5,
        human_turns: 1,
        shared_responses: 0,
        reconciliation: {
          computed_usd: 0.046,
          reported_usd: 0.047,
          // 46000 / 47000 = 0.97872... -> 0.9787, inside [0.9, 1.01] -> ok
          coverage: 0.9787,
          status: 'ok',
        },
      },
    },
    {
      tool: 'session_cost',
      args: { session_id: 'subag1', include_subagents: false },
      expect: {
        // 8000 + 6000 = 14000 -> 0.014
        cost_usd: 0.014,
        tokens: {
          // 1000 + 500 = 1500
          input: 1500,
          // 200 + 100 = 300
          output: 300,
          cache_read: 10000,
          cache_write_5m: 0,
          cache_write_1h: 0,
        },
        // 10000 / (1500 + 10000) = 10000 / 11500 = 0.86956... -> 0.8696
        cache: { hit_rate: 0.8696 },
        subagents: [],
        subagents_other: null,
        top_tools: [
          { name: 'Read', calls: 1, errors: 0 },
          { name: 'Task', calls: 1, errors: 0 },
        ],
        // main plus subagents, as above: 46000 / 47000 -> 0.9787
        reconciliation: { computed_usd: 0.046, coverage: 0.9787, status: 'ok' },
      },
    },
  ],
});
