// The Worker's entry module: handlers and Durable Object classes only (the
// runtime refuses other exports).
import { connect } from "cloudflare:sockets";

import { createWorker } from "./worker";

export { Egress } from "./egress";

export default createWorker({
  fetch: (input, init) => fetch(input, init),
  connect,
  egress: async (request, env) => {
    const namespace = env.EGRESS;
    const location = env.CONTAINER_LOCATION ?? "";
    if (namespace === undefined) {
      throw new Error("no EGRESS Durable Object binding");
    } else if (location === "") {
      // placed by the platform, near the first tunnel
      return namespace.get(namespace.idFromName("egress")).fetch(request);
    } else {
      const options = { locationHint: location as DurableObjectLocationHint };
      return namespace.get(namespace.idFromName("egress"), options).fetch(request);
    }
  },
});
