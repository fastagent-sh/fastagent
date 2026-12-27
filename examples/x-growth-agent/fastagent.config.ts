import { defineAgent } from "@fastagent-sh/fastagent";

/**
 * 24/7 cloud X (Twitter) growth agent backed by Duang (https://duang.ai):
 * - `codingTools: false`: no local shell or filesystem access; every external read/write goes through typed tools.
 * - Pi scripts can batch lookups and draft links. Publishing and ledger updates stay direct.
 */
export default defineAgent({
  codingTools: false,
  piCodemode: [
    "x_search_posts",
    "x_get_user_posts",
    "x_get_thread",
    "hn_search",
    "web_search",
    "github_recent_ships",
    "x_compose_link",
  ],
  maxSteps: 14,
  starters: [
    "/radar handle=@fastagent_sh | github=fastagent-sh/fastagent",
    "/ship",
  ],
});
