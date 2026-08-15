import type { SessionSnapshot } from "../../worker/src/session-manager.js";

export function sessionConnectHttpResult(snapshot: SessionSnapshot): {
  status: number;
  body: unknown;
} {
  if (snapshot.status === "error") {
    return {
      status: 502,
      body: {
        error: snapshot.lastError ?? "No se pudo iniciar la sesión de WhatsApp",
        session: snapshot,
      },
    };
  }
  return { status: 200, body: snapshot };
}
