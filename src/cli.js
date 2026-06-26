// Manual trigger: node src/cli.js PROJ-123
import { runMission } from "./mission.js";

const ticketKey = process.argv[2];

if (!ticketKey) {
  console.error("Usage: npm run run-ticket <TICKET-KEY>");
  console.error("Example: npm run run-ticket PROJ-123");
  process.exit(1);
}

runMission(ticketKey)
  .then((r) => process.exit(r.status === "pr-opened" ? 0 : 2))
  .catch((err) => {
    console.error(`\n✖ ${err.message}`);
    process.exit(1);
  });
