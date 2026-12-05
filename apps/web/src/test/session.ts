import { http, HttpResponse } from "msw";
import { connect } from "wagmi/actions";
import type { mockConfig } from "./render";
import { API, server } from "./msw";

export const USER_ID = "1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";
export const session = (address: string) => ({
  accessToken: "test-access",
  expiresIn: 900,
  user: { id: USER_ID, role: "USER", address },
});

/** Connected wallet + a refresh cookie the API accepts: the app restores a signed-in session on mount. */
export async function signedIn(config: ReturnType<typeof mockConfig>, address: string) {
  server.use(http.post(`${API}/auth/refresh`, () => HttpResponse.json(session(address))));
  const connector = config.connectors[0];
  if (!connector) throw new Error("no connector");
  await connect(config, { connector });
}
