// CLI: validate every fixture against the spec. Exit code 1 on any problem.
import { CONTRACT_DIR, checkAll, loadContract } from './contract.mjs';

const errors = checkAll(CONTRACT_DIR);
if (errors.length > 0) {
  for (const error of errors) console.error(`FAIL ${error}`);
  process.exit(1);
}
const count = new Set(loadContract(CONTRACT_DIR).cases.map((c) => c.file)).size;
console.log(`OK ${count} fixtures match api-v1.openapi.yaml`);
