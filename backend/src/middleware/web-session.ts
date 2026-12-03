import { randomUUID } from "node:crypto";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";

export type SessionEnv = { Variables: { ownerId: string } };

const COOKIE = "sid";
const THIRTY_DAYS_SECONDS = 2_592_000;

/**
 * The Web user is an anonymous session in a signed, HttpOnly cookie: no login. The owner id is
 * always derived here, on the server. A missing or tampered cookie simply starts a new session.
 */
export function webSession(secret: string, secure: boolean) {
  return createMiddleware<SessionEnv>(async (c, next) => {
    let sessionId = await getSignedCookie(c, secret, COOKIE);
    if (!sessionId) {
      sessionId = randomUUID();
      await setSignedCookie(c, COOKIE, sessionId, secret, {
        httpOnly: true,
        sameSite: "Lax",
        path: "/",
        maxAge: THIRTY_DAYS_SECONDS,
        secure,
      });
    }
    c.set("ownerId", `web:${sessionId}`);
    await next();
  });
}
