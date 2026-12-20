// The Worker's entry module: handlers only (the runtime refuses other exports).
import { connect } from "cloudflare:sockets";

import { createWorker } from "./worker";

export default createWorker({
  fetch: (input, init) => fetch(input, init),
  connect,
});
