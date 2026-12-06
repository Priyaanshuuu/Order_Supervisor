import { db } from "../_lib/server";

/** GET /healthz — liveness (doc 09 §4). */
export async function GET(): Promise<Response> {
  try {
    await db().merchant.count();
    return Response.json({ status: "ok" });
  } catch (err) {
    return Response.json({ status: "error", message: String(err) }, { status: 503 });
  }
}
