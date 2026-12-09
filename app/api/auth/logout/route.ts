import { NextResponse } from "next/server";
import { SESSION_COOKIE, PRIVATE_HEADERS } from "../../../../lib/request-access";
export async function POST() {
  const response = NextResponse.json({ ok: true }, { headers: PRIVATE_HEADERS });
  response.cookies.set(SESSION_COOKIE, "", { path: "/", maxAge: 0, httpOnly: true, sameSite: "strict", secure: process.env.CREW_INSECURE_LOOPBACK_COOKIE !== "true" });
  return response;
}
